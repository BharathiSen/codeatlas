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

    const [today] = (await readDailyStats(1))!

    expect(today.answers).toBe(3)
    expect(today.cached).toBe(1)
    expect(today.retrievalUsed).toBe(2)
    expect(today.fallbacks.no_matches).toBe(1)
    expect(today.fallbacks.unavailable).toBe(0)
    expect(today.promptTokens).toBe(4900)
    expect(today.p50Ms).toBe(1200)
  })

  it("never throws when the store is down", async () => {
    store.down = true

    await expect(
      recordAnswer({ cached: false, retrieval: { used: true }, latencyMs: 1, promptTokens: 1 })
    ).resolves.toBeUndefined()
    expect(await readDailyStats()).toBeNull()
  })
})
