import { beforeEach, describe, expect, it, vi } from "vitest"

/*
 * A tiny in-memory stand-in for the two Redis shapes metrics use (a hash and a
 * list), so recording and reading are tested against each other rather than
 * against a list of expected commands.
 */
const store = vi.hoisted(() => ({
  hashes: new Map<string, Map<string, number>>(),
  lists: new Map<string, string[]>(),
  down: false,
}))

vi.mock("@/lib/redis-cache-manager", () => {
  const chain = () => {
    const ops: Array<() => unknown> = []
    const api = {
      hincrby(key: string, field: string, by: number) {
        ops.push(() => {
          const hash = store.hashes.get(key) ?? new Map()
          hash.set(field, (hash.get(field) ?? 0) + by)
          store.hashes.set(key, hash)
        })
        return api
      },
      lpush(key: string, value: number) {
        ops.push(() => store.lists.set(key, [String(value), ...(store.lists.get(key) ?? [])]))
        return api
      },
      ltrim: () => api,
      expire: () => api,
      hgetall(key: string) {
        ops.push(() => Object.fromEntries([...(store.hashes.get(key) ?? new Map())].map(([k, v]) => [k, String(v)])))
        return api
      },
      lrange(key: string) {
        ops.push(() => store.lists.get(key) ?? [])
        return api
      },
      async exec() {
        return ops.map((op) => [null, op()])
      },
    }
    return api
  }

  return {
    RedisCacheManager: {
      getClient: async () => {
        if (store.down) throw new Error("REDIS_URL environment variable not configured")
        return { multi: chain, pipeline: chain }
      },
    },
  }
})

import { percentile, readDailyStats, recordAnswer } from "./metrics"

describe("percentile", () => {
  it("uses nearest rank", () => {
    const samples = Array.from({ length: 100 }, (_, i) => i + 1)
    expect(percentile(samples, 50)).toBe(50)
    expect(percentile(samples, 95)).toBe(95)
  })

  it("is null with no samples rather than zero", () => {
    expect(percentile([], 50)).toBeNull()
  })
})

describe("answer metrics", () => {
  beforeEach(() => {
    store.hashes.clear()
    store.lists.clear()
    store.down = false
  })

  it("counts answers by where their context came from", async () => {
    await recordAnswer({ cached: false, retrieval: { used: true }, latencyMs: 1200, promptTokens: 900 })
    await recordAnswer({ cached: true, retrieval: { used: true }, latencyMs: 40, promptTokens: 0 })
    await recordAnswer({
      cached: false, retrieval: { used: false, reason: "no_matches" }, latencyMs: 3000, promptTokens: 4000,
    })

    const { days: [today] } = (await readDailyStats(1))!

    expect(today.answers).toBe(3)
    expect(today.cached).toBe(1)
    expect(today.retrievalUsed).toBe(2)
    expect(today.fallbacks.no_matches).toBe(1)
    expect(today.fallbacks.unavailable).toBe(0)
    expect(today.promptTokens).toBe(4900)
    expect(today.p50Ms).toBe(1200)
  })

  it("totals the window, with percentiles over every day's samples", async () => {
    const yesterday = `metrics:${new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)}`
    store.hashes.set(yesterday, new Map([["answers", 2], ["cached", 1], ["retrieval_used", 1], ["fallback_unavailable", 1]]))
    store.lists.set(`${yesterday}:latency`, ["100", "200"])
    await recordAnswer({ cached: false, retrieval: { used: true }, latencyMs: 300, promptTokens: 10 })

    const { days, total } = (await readDailyStats(7))!

    expect(days).toHaveLength(7)
    expect(total.answers).toBe(3)
    expect(total.cached).toBe(1)
    expect(total.retrievalUsed).toBe(2)
    expect(total.fallbacks.unavailable).toBe(1)
    expect(total.p50Ms).toBe(200)
    expect(total.p95Ms).toBe(300)
  })

  it("keeps a latency distribution per stage, so slow answers can be attributed", async () => {
    for (const [retrievalMs, contextMs, firstTokenMs, latencyMs] of [
      [100, 300, 1000, 4000],
      [200, 500, 1500, 6000],
      [900, 1200, 2500, 9000],
    ]) {
      await recordAnswer({
        cached: false, retrieval: { used: true }, latencyMs, promptTokens: 1,
        timings: { retrievalMs, contextMs, firstTokenMs },
      })
    }
    // A cache hit has no stages; it must not drag the stage percentiles to zero.
    await recordAnswer({ cached: true, retrieval: { used: true }, latencyMs: 30, promptTokens: 0 })

    const { total } = (await readDailyStats(1))!

    expect(total.stages.retrieval).toEqual({ p50Ms: 200, p95Ms: 900 })
    expect(total.stages.context).toEqual({ p50Ms: 500, p95Ms: 1200 })
    expect(total.stages.firstToken).toEqual({ p50Ms: 1500, p95Ms: 2500 })
  })

  it("counts each provider's answers and speed apart, leaving cache hits out", async () => {
    for (const [provider, firstTokenMs, latencyMs] of [
      ["groq", 500, 2000],
      ["groq", 700, 2600],
      ["gemini", 4000, 9000],
    ] as const) {
      await recordAnswer({
        cached: false, retrieval: { used: true }, latencyMs, promptTokens: 1,
        timings: { firstTokenMs }, provider,
      })
    }
    await recordAnswer({ cached: true, retrieval: { used: true }, latencyMs: 30, promptTokens: 0 })

    const { providers } = (await readDailyStats(1))!.total

    expect(providers.groq).toEqual({ answers: 2, p50Ms: 2000, p95Ms: 2600, firstToken: { p50Ms: 500, p95Ms: 700 } })
    expect(providers.gemini).toEqual({ answers: 1, p50Ms: 9000, p95Ms: 9000, firstToken: { p50Ms: 4000, p95Ms: 4000 } })
  })

  it("sums grounded prompt tokens against the whole-repository prompt they replaced", async () => {
    await recordAnswer({
      cached: false, retrieval: { used: true }, latencyMs: 1, promptTokens: 3_000, wholeRepoTokens: 60_000,
    })
    await recordAnswer({
      cached: false, retrieval: { used: true }, latencyMs: 1, promptTokens: 5_000, wholeRepoTokens: 40_000,
    })
    // A fallback answer sent the whole repository; it saved nothing and is not counted.
    await recordAnswer({
      cached: false, retrieval: { used: false, reason: "unavailable" }, latencyMs: 1,
      promptTokens: 50_000, wholeRepoTokens: 50_000,
    })

    const { total } = (await readDailyStats(1))!

    expect(total.groundedPromptTokens).toBe(8_000)
    expect(total.groundedWholeRepoTokens).toBe(100_000)
  })

  it("reports an empty window as zero answers and no latency", async () => {
    const { total } = (await readDailyStats(7))!

    expect(total.answers).toBe(0)
    expect(total.p50Ms).toBeNull()
  })

  it("never throws when the store is down", async () => {
    store.down = true

    await expect(
      recordAnswer({ cached: false, retrieval: { used: true }, latencyMs: 1, promptTokens: 1 })
    ).resolves.toBeUndefined()
    expect(await readDailyStats()).toBeNull()
  })
})
