import { RedisCacheManager } from '@/lib/redis-cache-manager';
import { logger } from '@/lib/logger';
import type { RetrievalReportedReason } from '@/lib/retrieval';
import type { Provider } from '@/lib/gemini';

/** Every provider an answer can come from, in the order the stats page lists them. */
export const PROVIDERS: Provider[] = ['groq', 'gemini'];

/**
 * Daily answer metrics — the first numbers about the live system (L14).
 *
 * Until now a production question could only be answered from logs: how many
 * answers came from retrieval rather than the whole-repository fallback, how
 * often the cache served, how long an answer took. These counters make that a
 * page (`/stats`) instead of a log search.
 *
 * Two refinements answer "where does the time go?" and "what does retrieval
 * save?" (Appendix H, 5.10): a latency distribution per answer stage, and — for
 * grounded answers — the tokens sent beside the whole-repository prompt they
 * replaced.
 *
 * Best-effort by construction. Recording never throws and is never awaited on an
 * answer's path: a metrics outage must cost nothing but the metric. Keys expire
 * after a week, so the store holds at most eight small days.
 */

const RETENTION_SECONDS = 8 * 24 * 60 * 60;

/** Latency samples kept per day; percentiles are computed over these. */
const LATENCY_SAMPLES = 1_000;

export const FALLBACK_REASONS: RetrievalReportedReason[] = [
  'no_matches',
  'unavailable',
  'file_scoped',
  'not_attempted',
];

/**
 * Stages of an answer, each measured from the start of the request — so they
 * nest: retrieval ⊂ context ⊂ first token ⊂ total, and the gaps are the cost of
 * what lies between (prompt assembly; the model's time to first token).
 */
export const STAGES = ['retrieval', 'context', 'firstToken'] as const;
export type Stage = (typeof STAGES)[number];

export interface AnswerRecord {
  cached: boolean;
  retrieval: { used: boolean; reason?: RetrievalReportedReason };
  latencyMs: number;
  promptTokens: number;
  /**
   * Per-stage time in ms. `retrievalMs` is the search call alone; `contextMs`
   * and `firstTokenMs` run from request start. Absent stages (a cache hit, a
   * non-streamed answer's first token) are simply not sampled.
   */
  timings?: { retrievalMs?: number; contextMs?: number; firstTokenMs?: number };
  /** For a grounded answer: the whole-repository prompt retrieval replaced. */
  wholeRepoTokens?: number;
  /** Which provider generated it. Absent on a cache hit, which generated nothing. */
  provider?: Provider;
}

/** One provider's share of the answers it generated, and how fast. */
export interface ProviderStats extends Percentiles {
  answers: number;
  firstToken: Percentiles;
}

export interface Percentiles {
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface DayStats extends Percentiles {
  day: string;
  answers: number;
  cached: number;
  retrievalUsed: number;
  fallbacks: Record<RetrievalReportedReason, number>;
  promptTokens: number;
  stages: Record<Stage, Percentiles>;
  /** Prompt tokens sent by answers grounded in retrieval… */
  groundedPromptTokens: number;
  /** …and the whole-repository prompts those answers would have sent instead. */
  groundedWholeRepoTokens: number;
  providers: Record<Provider, ProviderStats>;
}

/** UTC calendar day, the bucket every counter is keyed by. */
export function dayKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/** Nearest-rank percentile; null for no samples. */
export function percentile(samples: number[], p: number): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(rank, 1)) - 1];
}

export async function recordAnswer(record: AnswerRecord): Promise<void> {
  try {
    const redis = await RedisCacheManager.getClient();
    const key = `metrics:${dayKey()}`;
    const field = record.retrieval.used
      ? 'retrieval_used'
      : `fallback_${record.retrieval.reason ?? 'not_attempted'}`;

    const tokens = (n: number) => Math.max(0, Math.round(n));
    const transaction = redis
      .multi()
      .hincrby(key, 'answers', 1)
      .hincrby(key, field, 1)
      .hincrby(key, 'cached', record.cached ? 1 : 0)
      .hincrby(key, 'prompt_tokens', tokens(record.promptTokens));

    // Only a grounded, uncached answer replaced a whole-repository prompt.
    if (record.retrieval.used && !record.cached && record.wholeRepoTokens) {
      transaction
        .hincrby(key, 'grounded_prompt_tokens', tokens(record.promptTokens))
        .hincrby(key, 'grounded_whole_repo_tokens', tokens(record.wholeRepoTokens));
    }
    if (record.provider) transaction.hincrby(key, `provider_${record.provider}`, 1);
    transaction.expire(key, RETENTION_SECONDS);

    const samples: Array<[suffix: string, ms: number | undefined]> = [
      ['latency', record.latencyMs],
      ['latency:retrieval', record.timings?.retrievalMs],
      ['latency:context', record.timings?.contextMs],
      ['latency:first_token', record.timings?.firstTokenMs],
    ];
    if (record.provider) {
      samples.push(
        [`latency:${record.provider}`, record.latencyMs],
        [`latency:first_token:${record.provider}`, record.timings?.firstTokenMs]
      );
    }
    for (const [suffix, ms] of samples) {
      if (ms === undefined) continue;
      transaction
        .lpush(`${key}:${suffix}`, Math.round(ms))
        .ltrim(`${key}:${suffix}`, 0, LATENCY_SAMPLES - 1)
        .expire(`${key}:${suffix}`, RETENTION_SECONDS);
    }

    await transaction.exec();
  } catch (error) {
    logger.debug(
      `Metrics not recorded: ${error instanceof Error ? error.message : 'unknown'}`,
      { prefix: 'Metrics' }
    );
  }
}

export interface WindowStats {
  /** One entry per day, newest first. */
  days: DayStats[];
  /** The whole window; `day` names its range, percentiles span every sample. */
  total: DayStats;
}

type ProviderSeries = `${Provider}Total` | `${Provider}FirstToken`;
type Samples = { total: number[] } & Record<Stage, number[]> & Record<ProviderSeries, number[]>;

const emptySamples = (): Samples => ({
  total: [], retrieval: [], context: [], firstToken: [],
  groqTotal: [], groqFirstToken: [], geminiTotal: [], geminiFirstToken: [],
});

function toStats(day: string, counts: Record<string, string>, samples: Samples): DayStats {
  const count = (name: string) => Number(counts[name] ?? 0);
  const percentiles = (values: number[]): Percentiles => ({
    p50Ms: percentile(values, 50),
    p95Ms: percentile(values, 95),
  });
  return {
    day,
    answers: count('answers'),
    cached: count('cached'),
    retrievalUsed: count('retrieval_used'),
    fallbacks: Object.fromEntries(
      FALLBACK_REASONS.map((reason) => [reason, count(`fallback_${reason}`)])
    ) as Record<RetrievalReportedReason, number>,
    promptTokens: count('prompt_tokens'),
    ...percentiles(samples.total),
    stages: Object.fromEntries(STAGES.map((stage) => [stage, percentiles(samples[stage])])) as Record<
      Stage,
      Percentiles
    >,
    groundedPromptTokens: count('grounded_prompt_tokens'),
    groundedWholeRepoTokens: count('grounded_whole_repo_tokens'),
    providers: Object.fromEntries(
      PROVIDERS.map((provider) => [
        provider,
        {
          answers: count(`provider_${provider}`),
          ...percentiles(samples[`${provider}Total`]),
          firstToken: percentiles(samples[`${provider}FirstToken`]),
        },
      ])
    ) as Record<Provider, ProviderStats>,
  };
}

/** The last `days` days and their total, or null when the store cannot be read. */
export async function readDailyStats(days = 7): Promise<WindowStats | null> {
  try {
    const redis = await RedisCacheManager.getClient();
    const today = Date.now();
    const keys = Array.from({ length: days }, (_, i) => `metrics:${dayKey(new Date(today - i * 86_400_000))}`);

    // Per day: the counters, then one sample list per series, in this order.
    const series: Array<[suffix: string, into: keyof Samples]> = [
      ['latency', 'total'],
      ['latency:retrieval', 'retrieval'],
      ['latency:context', 'context'],
      ['latency:first_token', 'firstToken'],
      ...PROVIDERS.flatMap((provider): Array<[string, keyof Samples]> => [
        [`latency:${provider}`, `${provider}Total`],
        [`latency:first_token:${provider}`, `${provider}FirstToken`],
      ]),
    ];
    const stride = 1 + series.length;

    const pipeline = redis.pipeline();
    for (const key of keys) {
      pipeline.hgetall(key);
      for (const [suffix] of series) pipeline.lrange(`${key}:${suffix}`, 0, -1);
    }
    const results = (await pipeline.exec()) ?? [];

    const totals: Record<string, string> = {};
    const allSamples = emptySamples();

    const perDay = keys.map((key, i) => {
      const counts = (results[i * stride]?.[1] ?? {}) as Record<string, string>;
      for (const [field, value] of Object.entries(counts)) {
        totals[field] = String(Number(totals[field] ?? 0) + Number(value));
      }
      const samples = emptySamples();
      series.forEach(([, into], s) => {
        const values = ((results[i * stride + 1 + s]?.[1] ?? []) as string[]).map(Number);
        samples[into] = values;
        allSamples[into].push(...values);
      });
      return toStats(key.slice('metrics:'.length), counts, samples);
    });

    return { days: perDay, total: toStats(`last ${days} days`, totals, allSamples) };
  } catch (error) {
    logger.warn(
      `Metrics unavailable: ${error instanceof Error ? error.message : 'unknown'}`,
      { prefix: 'Metrics' }
    );
    return null;
  }
}
