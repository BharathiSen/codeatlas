import { Redis } from 'ioredis';
import { logger } from './logger';

const DAILY_LIMIT = Number(process.env.AI_DAILY_LIMIT ?? 20);

/**
 * Budget for a signed-in user.
 *
 * Higher than the anonymous limit because the subject is now a real account
 * rather than a shared, spoofable address: the quota is attributable, so it can
 * be more generous without being easier to abuse.
 */
const USER_DAILY_LIMIT = Number(process.env.AI_USER_DAILY_LIMIT ?? 100);
const WINDOW_SECONDS = 24 * 60 * 60; // 24 hours in seconds

/**
 * What a slot is being spent on. Mapping a repository costs no model answer but
 * does cost backend time and embedding quota, so it has its own, hourly budget.
 */
export type Budget = 'ai' | 'map';

const BUDGETS: Record<Budget, { prefix: string; anonymous: number; user: number; windowSeconds: number }> = {
  ai: { prefix: 'ratelimit:v2:', anonymous: DAILY_LIMIT, user: USER_DAILY_LIMIT, windowSeconds: WINDOW_SECONDS },
  map: {
    prefix: 'ratelimit:map:v1:',
    anonymous: Number(process.env.REPO_MAP_HOURLY_LIMIT ?? 15),
    user: Number(process.env.REPO_MAP_USER_HOURLY_LIMIT ?? 40),
    windowSeconds: 60 * 60,
  },
};

/** Give one slot back without going below zero, or recreating a window that has expired. */
const REFUND_SCRIPT =
  "if tonumber(redis.call('get', KEYS[1]) or '0') > 0 then return redis.call('decr', KEYS[1]) end return 0";

/**
 * What to do when Redis is unreachable.
 *
 * Default is **fail closed**: a quota we cannot read is a quota we cannot
 * enforce, and an unenforced quota on a paid API is unbounded spend. Operators
 * who would rather stay available than protected can set
 * `RATE_LIMIT_FAIL_OPEN=true`. See notebook §15 D-15.
 */
const FAIL_OPEN = process.env.RATE_LIMIT_FAIL_OPEN === 'true';

export interface RateLimitInfo {
  allowed: boolean;
  remaining: number;
  limit: number;
  resetAt: number; // Unix timestamp when limit resets
  /** True when the limiter could not reach Redis and applied its fallback posture. */
  degraded?: boolean;
}

/**
 * Number of proxies between the client and this app.
 *
 * `x-forwarded-for` is a client-controllable list — anyone can send
 * `X-Forwarded-For: 1.2.3.4` and mint themselves a fresh quota. Only the hops
 * *appended by infrastructure you control* are trustworthy, so the real client
 * is counted from the right-hand end, not taken from the left.
 *
 * 0 (the default) means no trusted proxy: the header is ignored entirely and
 * every caller shares one bucket, which fails safe. Set it to 1 behind a single
 * reverse proxy, Vercel or Cloudflare.
 */
const TRUSTED_PROXY_HOPS = Number(process.env.TRUSTED_PROXY_HOPS ?? 0);

/**
 * Resolve the caller's address.
 *
 * Only the anonymous quota bucket is derived from this — a signed-in caller is
 * keyed on their account instead. Routes should call `getQuotaSubject()` in
 * `lib/auth.ts` rather than this directly, so the two never disagree.
 */
export function getClientIP(req: Request): string {
  if (TRUSTED_PROXY_HOPS > 0) {
    const forwarded = req.headers.get('x-forwarded-for');
    if (forwarded) {
      const hops = forwarded.split(',').map((h) => h.trim()).filter(Boolean);
      // The last entry was appended by the nearest proxy; step back one hop per
      // trusted proxy to reach the address that proxy actually observed.
      const candidate = hops[hops.length - TRUSTED_PROXY_HOPS];
      if (candidate) return candidate;
    }

    const realIp = req.headers.get('x-real-ip');
    if (realIp) return realIp;
  }

  return 'unknown';
}

export class RateLimiter {
  private static redis: Redis;

  private static async getClient(): Promise<Redis> {
    if (!this.redis) {
      const redisUrl = process.env.REDIS_URL;
      if (!redisUrl) {
        throw new Error('REDIS_URL environment variable not configured');
      }

      this.redis = new Redis(redisUrl, {
      /*
       * Fail fast rather than hang.
       *
       * ioredis defaults to 20 retries plus an offline queue, so with Redis
       * down a single command took ~10s to reject and an answering request
       * ~35s before it could return its 503 — measured. The quota's posture is
       * to refuse when it cannot be read, and a refusal is only useful if it
       * arrives promptly; a caller waiting half a minute for "try again" is a
       * worse outage than the one being reported.
       */
      maxRetriesPerRequest: 1,
      connectTimeout: 3000,
      commandTimeout: 3000,
    });

      this.redis.on('error', (error) => {
        logger.error(`Redis rate limiter error: ${error}`, { prefix: 'RateLimit' });
      });
    }

    return this.redis;
  }

  /**
   * v2 keys hold a plain integer so INCR can be used atomically. The previous
   * scheme stored JSON and required a read-modify-write, which lost increments
   * under concurrent requests from the same IP.
   */
  private static getKey(subject: string, budget: Budget): string {
    return `${BUDGETS[budget].prefix}${subject}`;
  }

  /** A signed-in subject is namespaced `user:`; everything else is anonymous. */
  private static limitFor(subject: string, budget: Budget): number {
    return subject.startsWith('user:') ? BUDGETS[budget].user : BUDGETS[budget].anonymous;
  }

  /** Shape returned when Redis is unavailable, per the configured posture. */
  private static degraded(subject: string, budget: Budget): RateLimitInfo {
    const limit = this.limitFor(subject, budget);
    return {
      allowed: FAIL_OPEN,
      remaining: FAIL_OPEN ? limit : 0,
      limit,
      resetAt: Math.floor(Date.now() / 1000) + BUDGETS[budget].windowSeconds,
      degraded: true,
    };
  }

  /** Read the caller's AI quota without consuming any of it. */
  static async check(subject: string): Promise<RateLimitInfo> {
    const limit = this.limitFor(subject, 'ai');
    try {
      const client = await this.getClient();
      const key = this.getKey(subject, 'ai');

      const [rawCount, ttl] = await Promise.all([client.get(key), client.ttl(key)]);
      const count = rawCount ? Number(rawCount) : 0;
      const secondsLeft = ttl > 0 ? ttl : WINDOW_SECONDS;

      return {
        allowed: count < limit,
        remaining: Math.max(0, limit - count),
        limit,
        resetAt: Math.floor(Date.now() / 1000) + secondsLeft,
      };
    } catch (error) {
      logger.error(`Rate limit check error: ${error}`, { prefix: 'RateLimit' });
      return this.degraded(subject, 'ai');
    }
  }

  /**
   * Take one slot from the caller's quota, *before* doing the work it pays for.
   *
   * The increment is the check: INCR is atomic, so of any number of requests
   * arriving together exactly `limit` see a count within it. Checking first and
   * counting afterwards would let all of them through. A refused request gives
   * its slot back; a caller whose work then fails should call `refund()`.
   *
   * The window TTL is attached only on the first increment, which makes the
   * window fixed rather than sliding.
   */
  static async reserve(subject: string, budget: Budget = 'ai'): Promise<RateLimitInfo> {
    const limit = this.limitFor(subject, budget);
    const { windowSeconds } = BUDGETS[budget];
    try {
      const client = await this.getClient();
      const key = this.getKey(subject, budget);

      const count = await client.incr(key);
      if (count === 1) {
        await client.expire(key, windowSeconds);
      }
      if (count > limit) {
        await this.refund(subject, budget);
      }

      const ttl = await client.ttl(key);
      const secondsLeft = ttl > 0 ? ttl : windowSeconds;

      logger.info(`Rate limit (${budget}) for ${subject}: ${Math.min(count, limit)}/${limit} used`, { prefix: 'RateLimit' });

      return {
        allowed: count <= limit,
        remaining: Math.max(0, limit - count),
        limit,
        resetAt: Math.floor(Date.now() / 1000) + secondsLeft,
      };
    } catch (error) {
      logger.error(`Rate limit reservation error: ${error}`, { prefix: 'RateLimit' });
      return this.degraded(subject, budget);
    }
  }

  /** Return a reserved slot. Never throws: a lost refund costs one request, not the response. */
  static async refund(subject: string, budget: Budget = 'ai'): Promise<void> {
    try {
      const client = await this.getClient();
      await client.eval(REFUND_SCRIPT, 1, this.getKey(subject, budget));
    } catch (error) {
      logger.error(`Rate limit refund error: ${error}`, { prefix: 'RateLimit' });
    }
  }
}

/**
 * The refusal sent when a caller has used their daily budget.
 *
 * Deliberately has no clock time: this runs on the server, whose time zone is
 * UTC on Vercel, so "Resets at 2:37 PM" was wrong for nearly every visitor.
 * The client formats `resetAt` in the visitor's own zone; this sentence is
 * correct for any other caller as it stands.
 */
export function quotaExhaustedRefusal(rateLimit: RateLimitInfo, subject: string) {
  const signedIn = subject.startsWith('user:');
  const hours = Math.max(1, Math.ceil((rateLimit.resetAt * 1000 - Date.now()) / 3_600_000));
  const message =
    `Daily limit of ${rateLimit.limit} AI requests reached. It resets in about ${hours} hour${hours === 1 ? '' : 's'}.` +
    (signedIn ? '' : ' Sign in with GitHub for a larger daily limit.');
  return { message, details: { rateLimited: true, signedIn, rateLimit } };
}
