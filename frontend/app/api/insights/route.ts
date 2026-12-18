import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { logger } from '@/lib/logger';
import { RedisCacheManager } from '@/lib/redis-cache-manager';
import { describeGenerationFailure, generateWithFallback } from '@/lib/gemini';
import { quotaExhaustedRefusal, RateLimiter, type RateLimitInfo } from '@/lib/rate-limiter';
import { getQuotaSubject } from '@/lib/auth';
import { forwardedSubject } from '@/lib/internal-call';
import { apiError, apiSuccess, ErrorCode, isValidRepoSegment } from '@/lib/api-response';
import {
  applyTokenBudget,
  estimateTokens,
  MAX_PROMPT_TOKENS,
} from '@/lib/prompt-generator';
import { withRequestId } from '@/lib/request-context';
import {
  buildInsightInstruction,
  insightCacheKey,
  isInsightKind,
  type CachedInsight,
  type InsightKind,
} from '@/lib/insights';

/**
 * Analyses run longer and produce more structure than a chat turn, so they get
 * more room to answer. Still bounded — this is a document, not an essay.
 */
/**
 * Short digest of the repository content an insight was derived from.
 *
 * The cache key was previously `{kind}:{owner}:{repo}` and therefore
 * content-blind: a repository that changed kept serving the analysis of its old
 * code until the TTL expired, silently. Including the digest makes a changed
 * repository a miss and an unchanged one a hit — the behaviour the cache was
 * always described as having.
 *
 * 16 hex characters is 64 bits: far beyond collision risk across one
 * repository's successive states, and short enough to keep keys readable.
 *
 * Lives here rather than in `lib/insights.ts` because that module is imported by
 * a client component and must stay free of Node builtins.
 */
function contentDigest(content: string): string {
  return createHash('sha256').update(content).digest('hex').slice(0, 16);
}

const INSIGHT_MAX_OUTPUT_TOKENS = 4096;

/**
 * How long a saved analysis lives, renewed each time it is viewed. Longer than
 * the repository cache on purpose: the key carries the content digest, so a
 * changed repository is a miss however long the entry lives. Eight days outlasts
 * the daily pre-run of the example repositories with room for a missed run.
 */
const INSIGHT_TTL_SECONDS = 8 * 24 * 60 * 60;

/**
 * Lower than the assistant's 0.8. These outputs are structural claims about a
 * codebase, where invention is the main failure mode and variety has no value.
 */
const INSIGHT_TEMPERATURE = 0.2;

/** Rough size of the framing text wrapped around the repository context. */
const INSIGHT_OVERHEAD_TOKENS = 1_500;

/**
 * Largest analysis prompt, by the four-characters estimate. Lower than the
 * general cap: an analysis is the one request that fills it, and Gemini's free
 * tier allows ~250,000 input tokens a minute, so a prompt cut to just under a
 * 250,000 estimate could exceed it in real tokens and be refused every time —
 * as tiangolo/typer was (D-73). 20% headroom absorbs the estimate's error.
 */
const INSIGHT_MAX_PROMPT_TOKENS = Math.min(
  Number(process.env.INSIGHT_MAX_PROMPT_TOKENS ?? 200_000),
  MAX_PROMPT_TOKENS
);

function refuseForQuota(rateLimit: RateLimitInfo, subject: string) {
  if (rateLimit.degraded) {
    return apiError(
      ErrorCode.QUOTA_UNAVAILABLE,
      'The usage quota service is unavailable, so analyses are paused. Please try again shortly.',
      503,
      { rateLimit }
    );
  }
  const refusal = quotaExhaustedRefusal(rateLimit, subject);
  return apiError(ErrorCode.RATE_LIMITED, refusal.message, 429, refusal.details);
}

async function handlePost(req: NextRequest) {
  try {
    // Signed-in users get their own budget; anonymous callers share one by
    // address; the daily pre-run of the examples names its own (internal-call).
    const quotaSubject = forwardedSubject(req) ?? (await getQuotaSubject(req));

    /*
     * `cache_only` asks whether a saved analysis exists, and never generates.
     * The panel asks on opening a tab, so a pre-run analysis shows at once.
     */
    const { username, repo, kind, force_refresh = false, cache_only = false } = await req.json();

    if (!username || !repo || !kind) {
      return apiError(
        ErrorCode.MISSING_PARAMETERS,
        'Fields "username", "repo" and "kind" are required.',
        400
      );
    }

    if (!isValidRepoSegment(username) || !isValidRepoSegment(repo)) {
      return apiError(
        ErrorCode.INVALID_REQUEST,
        'Owner and repository must contain only letters, numbers, dots, hyphens and underscores.',
        400
      );
    }

    if (!isInsightKind(kind)) {
      return apiError(ErrorCode.INVALID_REQUEST, `Unknown insight kind "${kind}".`, 400);
    }

    const insightKind = kind as InsightKind;
    const repoKey = `${username}/${repo}`;

    // Repository context comes from the same warm cache the assistant uses, and
    // is fetched *before* the cache lookup because the cache key is derived from
    // its content — an analysis of code that has since changed is not a hit.
    // The cost of that ordering is that a cached insight is unreachable once the
    // repository cache has expired; both share a TTL, so they generally lapse
    // together, and the 409 below tells the caller exactly how to recover.
    const repoData = await RedisCacheManager.getFromCache(username, repo);
    if (!repoData?.tree || !repoData?.content) {
      if (cache_only) return apiSuccess({ kind: insightKind, markdown: null }, { cached: false });
      return apiError(
        ErrorCode.REPO_NOT_FOUND,
        'This repository has not been ingested yet. Open it from the landing page first.',
        409
      );
    }

    const cacheKey = insightCacheKey(
      username,
      repo,
      insightKind,
      contentDigest(repoData.content)
    );


    // An analysis over an unchanged repository is deterministic enough to reuse,
    // and it is the most expensive thing this product does. Serve it from cache
    // without consuming quota — or even checking it: reading costs nothing.
    if (!force_refresh) {
      const cached = await RedisCacheManager.getRaw(cacheKey);
      if (cached) {
        try {
          const parsed: CachedInsight = JSON.parse(cached);
          logger.info(`Insight cache hit: ${insightKind} for ${repoKey}`, { prefix: 'Insights' });
          // Viewed, so kept: an analysis people open does not lapse between pre-runs.
          await RedisCacheManager.saveRaw(cacheKey, cached, INSIGHT_TTL_SECONDS);
          return apiSuccess(
            { kind: insightKind, markdown: parsed.markdown },
            { cached: true, usage: { truncated: parsed.truncated } }
          );
        } catch {
          // Malformed entry — fall through and regenerate rather than serve junk.
          logger.warn(`Discarding unparsable cache entry ${cacheKey}`, { prefix: 'Insights' });
        }
      }
    }

    if (cache_only) return apiSuccess({ kind: insightKind, markdown: null }, { cached: false });

    // Read-only; the slot itself is reserved just before generation.
    const rateLimitCheck = await RateLimiter.check(quotaSubject);
    if (!rateLimitCheck.allowed) return refuseForQuota(rateLimitCheck, quotaSubject);

    const instruction = buildInsightInstruction(insightKind);

    const overhead =
      INSIGHT_OVERHEAD_TOKENS + estimateTokens(instruction) + estimateTokens(repoData.tree);
    const budget = applyTokenBudget(repoData.content, overhead, INSIGHT_MAX_PROMPT_TOKENS);

    const prompt = `You are analysing a software repository. Work only from the material below.

REPOSITORY: ${repoKey}

FOLDER STRUCTURE:
${repoData.tree}

FILE CONTENT:
${budget.content}

${instruction}`;

    const promptTokens = estimateTokens(prompt);

    if (promptTokens > INSIGHT_MAX_PROMPT_TOKENS) {
      logger.warn(
        `Refusing ${insightKind} for ${repoKey}: ~${promptTokens} tokens over budget`,
        { prefix: 'Insights' }
      );
      return apiError(
        ErrorCode.CONTEXT_TOO_LARGE,
        'This repository is too large to analyse as a whole.',
        413,
        { estimatedTokens: promptTokens, maxTokens: INSIGHT_MAX_PROMPT_TOKENS }
      );
    }

    logger.info(
      `Generating ${insightKind} for ${repoKey} — ~${promptTokens} tokens` +
        (budget.truncated ? ', content truncated to fit budget' : ''),
      { prefix: 'Insights' }
    );

    const rateLimit = await RateLimiter.reserve(quotaSubject);
    if (!rateLimit.allowed) return refuseForQuota(rateLimit, quotaSubject);

    const markdown = await generateWithFallback(prompt, {
      temperature: INSIGHT_TEMPERATURE,
      maxOutputTokens: INSIGHT_MAX_OUTPUT_TOKENS,
    }).catch(async (error) => {
      await RateLimiter.refund(quotaSubject);
      throw error;
    });

    const record: CachedInsight = { markdown, truncated: budget.truncated };
    await RedisCacheManager.saveRaw(cacheKey, JSON.stringify(record), INSIGHT_TTL_SECONDS);

    return apiSuccess(
      { kind: insightKind, markdown },
      {
        cached: false,
        rateLimit,
        usage: { estimatedPromptTokens: promptTokens, truncated: budget.truncated },
      }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    logger.error(`Insight generation failed: ${message}`, { prefix: 'Insights' });

    const failure = describeGenerationFailure(message);
    return apiError(failure.code, failure.error, failure.status);
  }
}

/*
 * Wrapped so `apiSuccess` / `apiError` / `logger` all reach the same request
 * id without it being threaded through every call site.
 */
/** Seconds a serverless host may run this route: a whole-repository analysis can be a long generation (D-59). */
export const maxDuration = 300;

export const POST = withRequestId(handlePost);
