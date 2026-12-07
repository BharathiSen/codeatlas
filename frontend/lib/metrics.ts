import { RedisCacheManager } from '@/lib/redis-cache-manager';
import { logger } from '@/lib/logger';
import type { RetrievalReportedReason } from '@/lib/retrieval';

/**
 * Daily answer metrics — the first numbers about the live system (L14).
 *
 * Until now a production question could only be answered from logs: how many
 * answers came from retrieval rather than the whole-repository fallback, how
 * often the cache served, how long an answer took. These counters make that a
 * page (`/stats`) instead of a log search.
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

export interface AnswerRecord {
  cached: boolean;
  retrieval: { used: boolean; reason?: RetrievalReportedReason };
  latencyMs: number;
  promptTokens: number;
}

export interface DayStats {
  day: string;
  answers: number;
  cached: number;
  retrievalUsed: number;
  fallbacks: Record<RetrievalReportedReason, number>;
  promptTokens: number;
  p50Ms: number | null;
  p95Ms: number | null;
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

    await redis
      .multi()
      .hincrby(key, 'answers', 1)
      .hincrby(key, field, 1)
      .hincrby(key, 'cached', record.cached ? 1 : 0)
      .hincrby(key, 'prompt_tokens', Math.max(0, Math.round(record.promptTokens)))
      .expire(key, RETENTION_SECONDS)
      .lpush(`${key}:latency`, Math.round(record.latencyMs))
      .ltrim(`${key}:latency`, 0, LATENCY_SAMPLES - 1)
      .expire(`${key}:latency`, RETENTION_SECONDS)
      .exec();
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

function toStats(day: string, counts: Record<string, string>, latencies: number[]): DayStats {
  const count = (name: string) => Number(counts[name] ?? 0);
  return {
    day,
    answers: count('answers'),
    cached: count('cached'),
    retrievalUsed: count('retrieval_used'),
    fallbacks: Object.fromEntries(
      FALLBACK_REASONS.map((reason) => [reason, count(`fallback_${reason}`)])
    ) as Record<RetrievalReportedReason, number>,
    promptTokens: count('prompt_tokens'),
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
  };
}

/** The last `days` days and their total, or null when the store cannot be read. */
export async function readDailyStats(days = 7): Promise<WindowStats | null> {
  try {
    const redis = await RedisCacheManager.getClient();
    const today = Date.now();
    const keys = Array.from({ length: days }, (_, i) => `metrics:${dayKey(new Date(today - i * 86_400_000))}`);

    const pipeline = redis.pipeline();
    for (const key of keys) {
      pipeline.hgetall(key);
      pipeline.lrange(`${key}:latency`, 0, -1);
    }
    const results = (await pipeline.exec()) ?? [];

    const totals: Record<string, string> = {};
    const allLatencies: number[] = [];

    const perDay = keys.map((key, i) => {
      const counts = (results[i * 2]?.[1] ?? {}) as Record<string, string>;
      const latencies = ((results[i * 2 + 1]?.[1] ?? []) as string[]).map(Number);
      for (const [field, value] of Object.entries(counts)) {
        totals[field] = String(Number(totals[field] ?? 0) + Number(value));
      }
      allLatencies.push(...latencies);
      return toStats(key.slice('metrics:'.length), counts, latencies);
    });

    return { days: perDay, total: toStats(`last ${days} days`, totals, allLatencies) };
  } catch (error) {
    logger.warn(
      `Metrics unavailable: ${error instanceof Error ? error.message : 'unknown'}`,
      { prefix: 'Metrics' }
    );
    return null;
  }
}
