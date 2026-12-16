import { beforeEach, describe, expect, it, vi } from "vitest"
// `vi.mock` is hoisted above imports, so the fake below is in place before
// rate-limiter pulls in ioredis.
import { getClientIP, quotaExhaustedRefusal, RateLimiter } from "./rate-limiter"

/**
 * In-memory stand-in for the bits of ioredis the limiter uses. `failing` makes
 * every call throw so the degraded posture can be exercised.
 */
const store = new Map<string, number>()
const ttls = new Map<string, number>()
let failing = false

vi.mock("ioredis", () => {
  class FakeRedis {
    on() {}
    async incr(key: string) {
      if (failing) throw new Error("redis down")
      const next = (store.get(key) ?? 0) + 1
      store.set(key, next)
      return next
    }
    async get(key: string) {
      if (failing) throw new Error("redis down")
      const v = store.get(key)
      return v === undefined ? null : String(v)
    }
    async expire(key: string, seconds: number) {
      if (failing) throw new Error("redis down")
      ttls.set(key, seconds)
      return 1
    }
    // Stands in for the one script the limiter runs: decrement, never below zero.
    async eval(_script: string, _keys: number, key: string) {
      if (failing) throw new Error("redis down")
      const count = store.get(key) ?? 0
      if (count > 0) store.set(key, count - 1)
      return Math.max(0, count - 1)
    }
    async ttl(key: string) {
      if (failing) throw new Error("redis down")
      return ttls.get(key) ?? -1
    }
  }
  return { Redis: FakeRedis, default: FakeRedis }
})

// Read lazily inside RateLimiter.getClient(), so setting it here is enough.
process.env.REDIS_URL = "redis://localhost:6379"

beforeEach(() => {
  store.clear()
  ttls.clear()
  failing = false
  // The limiter memoises its client; clear it so each test starts clean.
  ;(RateLimiter as unknown as { redis?: unknown }).redis = undefined
})

describe("getClientIP", () => {
  const req = (headers: Record<string, string>) =>
    new Request("https://example.com", { headers })

  it("ignores forwarding headers when no proxy is trusted", () => {
    // The default posture: a spoofed header must not mint a fresh quota.
    expect(getClientIP(req({ "x-forwarded-for": "1.2.3.4" }))).toBe("unknown")
    expect(getClientIP(req({ "x-real-ip": "9.9.9.9" }))).toBe("unknown")
  })

  it("returns 'unknown' when no headers are present", () => {
    expect(getClientIP(req({}))).toBe("unknown")
  })
})

describe("RateLimiter", () => {
  it("reports a full quota before any request", async () => {
    const info = await RateLimiter.check("ip:a")

    expect(info.allowed).toBe(true)
    expect(info.remaining).toBe(info.limit)
  })

  it("consumes quota on reserve", async () => {
    await RateLimiter.reserve("ip:b")
    const info = await RateLimiter.check("ip:b")

    expect(info.remaining).toBe(info.limit - 1)
  })

  it("counts concurrent reservations without losing any", async () => {
    // The old read-modify-write lost increments here; INCR must not.
    await Promise.all(Array.from({ length: 10 }, () => RateLimiter.reserve("ip:c")))
    const info = await RateLimiter.check("ip:c")

    expect(info.remaining).toBe(info.limit - 10)
  })

  it("refuses once the limit is reached", async () => {
    const limit = (await RateLimiter.check("ip:d")).limit
    for (let i = 0; i < limit; i++) await RateLimiter.reserve("ip:d")

    const info = await RateLimiter.check("ip:d")
    expect(info.allowed).toBe(false)
    expect(info.remaining).toBe(0)
  })

  it("keeps remaining at zero rather than going negative", async () => {
    const limit = (await RateLimiter.check("ip:e")).limit
    for (let i = 0; i < limit + 5; i++) await RateLimiter.reserve("ip:e")

    expect((await RateLimiter.check("ip:e")).remaining).toBe(0)
  })

  it("admits only the limit when more requests than that arrive at once", async () => {
    const limit = (await RateLimiter.check("ip:race")).limit
    const results = await Promise.all(
      Array.from({ length: limit + 30 }, () => RateLimiter.reserve("ip:race"))
    )

    expect(results.filter((r) => r.allowed)).toHaveLength(limit)
    // The refused ones gave their slot back, so the count is exactly the limit.
    expect(store.get("ratelimit:v2:ip:race")).toBe(limit)
  })

  it("gives the slot back on refund, and never goes below zero", async () => {
    await RateLimiter.reserve("ip:refund")
    await RateLimiter.refund("ip:refund")
    await RateLimiter.refund("ip:refund")

    expect(store.get("ratelimit:v2:ip:refund")).toBe(0)
  })

  it("does not throw when a refund cannot reach Redis", async () => {
    failing = true
    await expect(RateLimiter.refund("ip:x")).resolves.toBeUndefined()
  })

  it("counts repository mapping separately from AI answers", async () => {
    const mapped = await RateLimiter.reserve("ip:m", "map")

    expect(mapped.limit).not.toBe((await RateLimiter.check("ip:m")).limit)
    expect((await RateLimiter.check("ip:m")).remaining).toBe((await RateLimiter.check("ip:m")).limit)
  })

  it("fails closed and flags degradation when Redis is unreachable", async () => {
    failing = true
    const info = await RateLimiter.check("ip:f")

    expect(info.degraded).toBe(true)
    expect(info.allowed).toBe(false)
  })
})

describe("RateLimiter — tiered limits", () => {
  it("gives a signed-in user a larger budget than an anonymous caller", async () => {
    const anon = await RateLimiter.check("ip:1.2.3.4")
    const user = await RateLimiter.check("user:4242")

    expect(user.limit).toBeGreaterThan(anon.limit)
  })

  it("keeps a user bucket separate from an address bucket", async () => {
    // Signing in must not inherit — or be charged for — the shared anonymous
    // bucket the same browser was using a moment earlier.
    await RateLimiter.reserve("ip:1.2.3.4")

    expect((await RateLimiter.check("user:4242")).remaining).toBe(
      (await RateLimiter.check("user:4242")).limit
    )
  })

  it("enforces the user limit rather than the anonymous one", async () => {
    const limit = (await RateLimiter.check("user:99")).limit
    for (let i = 0; i < limit; i++) await RateLimiter.reserve("user:99")

    expect((await RateLimiter.check("user:99")).allowed).toBe(false)
  })
})

describe("quotaExhaustedRefusal", () => {
  const resetAt = Math.floor(Date.now() / 1000) + 5 * 3600 - 60
  const info = { allowed: false, remaining: 0, limit: 20, resetAt }

  it("names no clock time, and points an anonymous caller at sign-in", () => {
    const { message, details } = quotaExhaustedRefusal(info, "ip:1.2.3.4")
    expect(message).toBe(
      "Daily limit of 20 AI requests reached. It resets in about 5 hours. Sign in with GitHub for a larger daily limit."
    )
    expect(details).toMatchObject({ rateLimited: true, signedIn: false, rateLimit: info })
  })

  it("does not suggest signing in to someone who already has", () => {
    const { message, details } = quotaExhaustedRefusal({ ...info, limit: 100 }, "user:42")
    expect(message).not.toMatch(/Sign in/)
    expect(details.signedIn).toBe(true)
  })
})
