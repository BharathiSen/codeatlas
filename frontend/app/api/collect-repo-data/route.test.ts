import { beforeEach, describe, expect, it, vi } from "vitest"

const cached = { summary: "s", tree: "lib/", content: "module.exports = cors", files: [] }

vi.mock("@/lib/redis-cache-manager", () => ({
  RedisCacheManager: {
    getFromCache: vi.fn(async () => cached),
    saveToCache: vi.fn(async () => undefined),
  },
}))

vi.mock("@/lib/auth", () => ({
  getQuotaSubject: async () => "ip:test-ip",
}))

vi.mock("@/lib/rate-limiter", () => ({
  RateLimiter: { reserve: vi.fn() },
}))

vi.mock("@/lib/github", () => ({
  fetchRepoSize: vi.fn(async () => ({ sizeKb: 100, isPrivate: false })),
}))

vi.mock("@/lib/retrieval", () => ({
  indexRepository: vi.fn(async () => true),
}))

// `after` defers work past the response; run it inline so the test can see it.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => Promise<void>) => void task(),
}))

import type { NextRequest } from "next/server"
import { POST } from "./route"
import { indexRepository } from "@/lib/retrieval"
import { RateLimiter } from "@/lib/rate-limiter"
import { internalCallHeaders } from "@/lib/internal-call"

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://localhost/api/collect-repo-data", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }) as unknown as NextRequest

beforeEach(() => {
  vi.clearAllMocks()
  process.env.GITINGEST_API_URL = "http://ingest.test"
  delete process.env.INGEST_SERVICE_TOKEN
  vi.mocked(RateLimiter.reserve).mockResolvedValue({
    allowed: true, remaining: 14, limit: 15, resetAt: Math.floor(Date.now() / 1000) + 3600,
  })
})

describe("POST /api/collect-repo-data — mapping limit", () => {
  const body = { username: "expressjs", repo: "cors", force_refresh: true }
  const ingest = () =>
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(cached))

  it("does not count a repository served from cache", async () => {
    await POST(post({ username: "expressjs", repo: "cors" }))
    expect(RateLimiter.reserve).not.toHaveBeenCalled()
  })

  it("counts an ingestion against the caller, including a forced refresh", async () => {
    const fetchSpy = ingest()
    expect((await POST(post(body))).status).toBe(200)
    expect(RateLimiter.reserve).toHaveBeenCalledWith("ip:test-ip", "map")
    fetchSpy.mockRestore()
  })

  it("leaves indexing a fresh ingestion to the service that fetched it", async () => {
    const fetchSpy = ingest()
    await POST(post(body))
    expect(indexRepository).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it("refuses with 429, without calling the backend, once the limit is used", async () => {
    vi.mocked(RateLimiter.reserve).mockResolvedValue({
      allowed: false, remaining: 0, limit: 15, resetAt: Math.floor(Date.now() / 1000) + 600,
    })
    const fetchSpy = ingest()

    const res = await POST(post(body))

    expect(res.status).toBe(429)
    expect((await res.json()).code).toBe("rate_limited")
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it("fails closed when the limit cannot be read", async () => {
    vi.mocked(RateLimiter.reserve).mockResolvedValue({
      allowed: false, remaining: 0, limit: 15, resetAt: 0, degraded: true,
    })
    expect((await POST(post(body))).status).toBe(503)
  })

  it("charges the original caller for a trusted internal call", async () => {
    process.env.INGEST_SERVICE_TOKEN = "test-token"
    const fetchSpy = ingest()
    await POST(post(body, internalCallHeaders("user:42")))
    expect(RateLimiter.reserve).toHaveBeenCalledWith("user:42", "map")
    fetchSpy.mockRestore()
  })

  it("ignores a forwarded caller without the right token", async () => {
    process.env.INGEST_SERVICE_TOKEN = "test-token"
    const fetchSpy = ingest()
    await POST(post(body, { "x-quota-subject": "user:42", "x-service-token": "guess" }))
    expect(RateLimiter.reserve).toHaveBeenCalledWith("ip:test-ip", "map")
    fetchSpy.mockRestore()
  })
})

describe("POST /api/collect-repo-data — cache hit", () => {
  it("serves the cached repository without re-ingesting", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")

    const body = await (await POST(post({ username: "expressjs", repo: "cors" }))).json()

    expect(body).toMatchObject({ success: true, cached: true, data: cached })
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it("still makes sure the repository is indexed", async () => {
    // A cached repository whose vectors were lost (a recreated cluster, a failed
    // run) would otherwise wait on an index nobody is building. Indexing is
    // incremental, so for an indexed repository this embeds nothing.
    await POST(post({ username: "expressjs", repo: "cors" }))

    // By name only: the service fetches the code itself (D-75).
    expect(indexRepository).toHaveBeenCalledWith("expressjs", "cors")
  })
})
