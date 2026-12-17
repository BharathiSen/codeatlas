import { beforeEach, describe, expect, it, vi } from "vitest"

/*
 * Every dependency that costs money, touches the network or needs a running
 * service is mocked. What is under test is the handler's decision-making:
 * what it validates, what it refuses, and the shape of what it returns.
 */

// `after` defers work past the response; counted, then run inline so the test sees it.
const deferred = vi.hoisted(() => ({ count: 0 }))
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => Promise<void>) => {
    deferred.count += 1
    void task()
  },
}))

const rateLimit = {
  allowed: true,
  remaining: 19,
  limit: 20,
  resetAt: Math.floor(Date.now() / 1000) + 3600,
  degraded: false as boolean | undefined,
}

vi.mock("@/lib/auth", () => ({
  // Identity resolution is exercised in lib/auth's own surface; here the
  // handler only needs a stable subject to key the quota on.
  getQuotaSubject: async () => "ip:test-ip",
}))

vi.mock("@/lib/rate-limiter", async (importOriginal) => ({
  quotaExhaustedRefusal: (await importOriginal<typeof import("@/lib/rate-limiter")>()).quotaExhaustedRefusal,
  RateLimiter: {
    check: vi.fn(async () => rateLimit),
    reserve: vi.fn(async () => rateLimit),
    refund: vi.fn(async () => {}),
  },
}))

vi.mock("@/lib/redis-cache-manager", () => ({
  RedisCacheManager: {
    hasCache: vi.fn(async () => true),
    getFromCache: vi.fn(async () => ({ tree: "src/\n  index.ts", content: "console.log(1)" })),
    // Answer cache: a miss by default, so most tests exercise the generating path.
    getRaw: vi.fn(async () => null),
    saveRaw: vi.fn(async () => {}),
  },
}))

vi.mock("@/lib/gemini", async (importOriginal) => ({
  // The real failure wording, so error paths are tested as visitors see them.
  describeGenerationFailure: (await importOriginal<typeof import("@/lib/gemini")>()).describeGenerationFailure,
  isContentBlock: (await importOriginal<typeof import("@/lib/gemini")>()).isContentBlock,
  RESTART: (await importOriginal<typeof import("@/lib/gemini")>()).RESTART,
  generateWithFallback: vi.fn(async () => "a grounded answer"),
  streamWithFallback: vi.fn(async function* () {
    yield "partial "
    yield "answer"
  }),
}))

vi.mock("@/lib/retrieval", async (importOriginal) => ({
  toSources: (await importOriginal<typeof import("@/lib/retrieval")>()).toSources,
  retrieve: vi.fn(async () => ({ chunks: [], available: false })),
  buildRetrievedContext: vi.fn(() => ({ context: "", used: 0, omitted: 0 })),
}))

vi.mock("@/lib/github", () => ({
  fetchFileContent: vi.fn(async () => "file body"),
}))

vi.mock("@/lib/metrics", () => ({
  recordAnswer: vi.fn(async () => {}),
}))

import { POST } from "./route"
import { RedisCacheManager } from "@/lib/redis-cache-manager"
import { generateWithFallback, RESTART, streamWithFallback } from "@/lib/gemini"
import { RateLimiter } from "@/lib/rate-limiter"
import { buildRetrievedContext, retrieve } from "@/lib/retrieval"
import { recordAnswer } from "@/lib/metrics"

function post(body: unknown) {
  return new Request("http://localhost/api/gemini", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

const valid = { username: "owner", repo: "name", query: "what is this?", history: [] }

beforeEach(() => {
  vi.clearAllMocks()
  rateLimit.allowed = true
  rateLimit.degraded = false
  vi.mocked(RateLimiter.check).mockResolvedValue({ ...rateLimit })
  vi.mocked(RateLimiter.reserve).mockResolvedValue({ ...rateLimit })
  vi.mocked(retrieve).mockResolvedValue({ chunks: [], available: false })
  vi.mocked(RedisCacheManager.getRaw).mockResolvedValue(null)
  // Reset explicitly: `clearAllMocks` clears calls but keeps implementations, so
  // a test that makes the repository cache miss would otherwise leak that into
  // every test declared after it.
  vi.mocked(RedisCacheManager.hasCache).mockResolvedValue(true)
  vi.mocked(RedisCacheManager.getFromCache).mockResolvedValue({
    tree: "src/\n  index.ts",
    content: "console.log(1)",
  })
})

describe("POST /api/gemini — validation", () => {
  it("rejects a missing repository", async () => {
    const body = await (await POST(post({ query: "hi" }))).json()
    expect(body.code).toBe("missing_parameters")
  })

  it("rejects an empty query", async () => {
    const body = await (await POST(post({ ...valid, query: "   " }))).json()
    expect(body.code).toBe("missing_parameters")
  })

  it("rejects path traversal in the owner", async () => {
    const res = await POST(post({ ...valid, username: "../.." }))
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe("invalid_request")
  })

  it("rejects a userinfo trick in the owner", async () => {
    const body = await (await POST(post({ ...valid, username: "a@evil.com" }))).json()
    expect(body.code).toBe("invalid_request")
  })

  it("refuses before spending quota", async () => {
    await POST(post({ ...valid, username: "../.." }))
    expect(RateLimiter.reserve).not.toHaveBeenCalled()
  })
})

describe("POST /api/gemini — quota", () => {
  it("returns 429 with a stable code when the daily limit is reached", async () => {
    vi.mocked(RateLimiter.check).mockResolvedValue({ ...rateLimit, allowed: false })

    const res = await POST(post(valid))
    expect(res.status).toBe(429)
    expect((await res.json()).code).toBe("rate_limited")
  })

  it("returns 503 when the quota store is unreachable — it fails closed", async () => {
    vi.mocked(RateLimiter.check).mockResolvedValue({
      ...rateLimit, allowed: false, degraded: true,
    })

    const res = await POST(post(valid))
    expect(res.status).toBe(503)
    expect((await res.json()).code).toBe("quota_unavailable")
  })

  it("reserves quota before the model is called, and keeps it on success", async () => {
    await POST(post(valid))

    expect(RateLimiter.reserve).toHaveBeenCalledOnce()
    expect(vi.mocked(RateLimiter.reserve).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(generateWithFallback).mock.invocationCallOrder[0]
    )
    expect(RateLimiter.refund).not.toHaveBeenCalled()
  })

  it("never calls the model when another request took the last slot", async () => {
    vi.mocked(RateLimiter.reserve).mockResolvedValue({ ...rateLimit, allowed: false })

    const res = await POST(post(valid))

    expect(res.status).toBe(429)
    expect(generateWithFallback).not.toHaveBeenCalled()
  })

  it("refunds when generation fails", async () => {
    vi.mocked(generateWithFallback).mockRejectedValueOnce(new Error("model down"))

    await POST(post(valid))

    expect(RateLimiter.refund).toHaveBeenCalledOnce()
  })

  it("refunds a stream that fails before any text", async () => {
    vi.mocked(streamWithFallback).mockImplementationOnce(async function* () {
      throw new Error("model down")
    })

    await (await POST(post({ ...valid, stream: true }))).text()

    expect(RateLimiter.refund).toHaveBeenCalledOnce()
  })

  it("refunds when the provider fails after text was sent", async () => {
    vi.mocked(streamWithFallback).mockImplementationOnce(async function* () {
      yield "half an answer"
      throw new Error("Error reading from the stream")
    })

    await (await POST(post({ ...valid, stream: true }))).text()

    expect(RateLimiter.refund).toHaveBeenCalledOnce()
  })

  it("keeps the charge when the model blocks its own answer part-way", async () => {
    // Otherwise a prompt crafted to end in a block would read most of an answer for free.
    vi.mocked(streamWithFallback).mockImplementationOnce(async function* () {
      yield "most of an answer"
      throw new Error("Candidate was blocked due to RECITATION")
    })

    await (await POST(post({ ...valid, stream: true }))).text()

    expect(RateLimiter.refund).not.toHaveBeenCalled()
  })

  it("keeps the charge when the visitor disconnects mid-answer", async () => {
    let resume = () => {}
    const paused = new Promise<void>((resolve) => { resume = resolve })
    let finished = () => {}
    const closed = new Promise<void>((resolve) => { finished = resolve })
    vi.mocked(streamWithFallback).mockImplementationOnce(async function* () {
      try {
        yield "half an answer"
        await paused
        yield "the rest"
      } finally {
        finished()
      }
    })

    const reader = (await POST(post({ ...valid, stream: true }))).body!.getReader()
    await reader.read()
    await reader.cancel()
    resume()
    await closed
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(RateLimiter.refund).not.toHaveBeenCalled()
  })
})

describe("POST /api/gemini — success envelope", () => {
  it("returns the answer with usage and rate-limit metadata", async () => {
    const body = await (await POST(post(valid))).json()

    expect(body.success).toBe(true)
    expect(body.response).toBe("a grounded answer")
    expect(body.rateLimit).toBeDefined()
    expect(body.usage.estimatedPromptTokens).toBeGreaterThan(0)
  })

  it("reports that retrieval was not used when the service is unreachable", async () => {
    vi.mocked(retrieve).mockResolvedValue({
      chunks: [], available: false, reason: "unavailable",
    })

    const body = await (await POST(post(valid))).json()
    expect(body.usage.retrieval).toEqual({ used: false, reason: "unavailable" })
  })

  it("distinguishes an un-indexed repository from a broken retrieval service", async () => {
    /*
     * Both degrade to whole-repository context, deliberately — but they mean
     * completely different things to whoever is reading the logs. Conflating
     * them is how retrieval stayed silently broken in production (D-42).
     */
    vi.mocked(retrieve).mockResolvedValue({
      chunks: [], available: false, reason: "no_matches",
    })

    const body = await (await POST(post(valid))).json()
    expect(body.usage.retrieval).toEqual({ used: false, reason: "no_matches" })
    expect(body.success).toBe(true) // still answers — the fallback is not a failure
  })

  it("records one metric per answer, with the same provenance it reports", async () => {
    vi.mocked(recordAnswer).mockClear()
    vi.mocked(retrieve).mockResolvedValue({
      chunks: [], available: false, reason: "no_matches",
    })

    await POST(post(valid))

    expect(recordAnswer).toHaveBeenCalledTimes(1)
    expect(recordAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ cached: false, retrieval: { used: false, reason: "no_matches" } })
    )
  })

  it("records metrics through after(), not as a promise a serverless host may freeze", async () => {
    vi.mocked(recordAnswer).mockClear()
    deferred.count = 0

    await POST(post(valid))

    expect(deferred.count).toBe(1)
    expect(recordAnswer).toHaveBeenCalledTimes(1)
  })

  it("reports retrieval when the index answers", async () => {
    vi.mocked(retrieve).mockResolvedValue({
      available: true,
      chunks: [{
        path: "lib/a.ts", symbol: "f", language: "typescript", kind: "definition",
        start_line: 1, end_line: 9, text: "export function f() {}", score: 0.5,
      }],
    })
    vi.mocked(buildRetrievedContext).mockReturnValue({
      context: "--- lib/a.ts ---\nexport function f() {}", used: 1, omitted: 0,
    })

    const body = await (await POST(post(valid))).json()
    expect(body.usage.retrieval).toEqual({
      used: true,
      chunks: 1,
      sources: [{ path: "lib/a.ts", symbol: "f", startLine: 1, endLine: 9 }],
    })
  })

  it("reports and records which model answered", async () => {
    vi.mocked(generateWithFallback).mockImplementationOnce(async (_prompt, options) => {
      options?.onAnswer?.({ provider: "groq", model: "openai/gpt-oss-120b" })
      return "a grounded answer"
    })
    const body = await (await POST(post(valid))).json()
    expect(body.usage.answeredBy).toEqual({ provider: "groq", model: "openai/gpt-oss-120b" })
    expect(vi.mocked(recordAnswer).mock.calls[0][0].provider).toBe("groq")
  })

  it("records stage timings and the whole-repository prompt a grounded answer replaced", async () => {
    vi.mocked(RedisCacheManager.getFromCache).mockResolvedValue({
      tree: "src/", content: "x".repeat(40_000), // ~10,000 tokens if sent whole
    })
    vi.mocked(retrieve).mockResolvedValue({
      available: true,
      chunks: [{
        path: "lib/a.ts", symbol: "f", language: "typescript", kind: "definition",
        start_line: 1, end_line: 9, text: "export function f() {}", score: 0.5,
      }],
    })
    vi.mocked(buildRetrievedContext).mockReturnValue({ context: "--- lib/a.ts ---", used: 1, omitted: 0 })

    await POST(post(valid))

    const record = vi.mocked(recordAnswer).mock.calls[0][0]
    expect(record.timings?.retrievalMs).toBeGreaterThanOrEqual(0)
    expect(record.timings?.contextMs).toBeGreaterThanOrEqual(record.timings!.retrievalMs!)
    // Not streamed, so there is no first token to time.
    expect(record.timings?.firstTokenMs).toBeUndefined()
    expect(record.wholeRepoTokens).toBeGreaterThanOrEqual(10_000)
    expect(record.promptTokens).toBeLessThan(record.wholeRepoTokens!)
  })

  it("does not claim a saving for an answer that sent the whole repository", async () => {
    await POST(post(valid)) // retrieval unavailable: whole-repository fallback

    const record = vi.mocked(recordAnswer).mock.calls[0][0]
    expect(record.wholeRepoTokens).toBeUndefined()
    expect(record.timings?.retrievalMs).toBeGreaterThanOrEqual(0) // it was still attempted
  })

  /*
   * D-48. These two paths never call retrieval at all. They used to report
   * `reason: 'unavailable'` anyway, because the reason defaulted when unset —
   * so "we did not ask" was indistinguishable from "the vector store is down",
   * which is the ambiguity D-44 added this field to remove.
   */
  it("reports a file-scoped question as a deliberate skip, not an outage", async () => {
    const body = await (
      await POST(post({ ...valid, filePath: "lib/a.ts", fetchOnlyCurrentFile: true }))
    ).json()

    expect(body.usage.retrieval).toEqual({ used: false, reason: "file_scoped" })
    expect(retrieve).not.toHaveBeenCalled()
  })

  it("reports absent repository context as not attempted, not unavailable", async () => {
    // hasCache says yes, getFromCache says no — the key lapsed between the two.
    // There is nothing to retrieve against, so retrieval is never reached.
    vi.mocked(RedisCacheManager.getFromCache).mockResolvedValue(null)

    const body = await (await POST(post(valid))).json()

    expect(body.usage.retrieval).toEqual({ used: false, reason: "not_attempted" })
    expect(retrieve).not.toHaveBeenCalled()
    expect(body.success).toBe(true) // still answers
  })
})

describe("POST /api/gemini — streaming", () => {
  it("streams NDJSON when asked", async () => {
    const res = await POST(post({ ...valid, stream: true }))

    expect(res.headers.get("content-type")).toContain("x-ndjson")

    const events = (await res.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))

    expect(events.filter((e) => e.type === "chunk").map((e) => e.text).join("")).toBe(
      "partial answer"
    )
    expect(events.at(-1).type).toBe("done")
    expect(events.at(-1).rateLimit).toBeDefined()
  })

  it("tells the client to clear the text when generation restarts, and saves only the new answer", async () => {
    vi.mocked(streamWithFallback).mockImplementationOnce(async function* () {
      yield "half"
      yield RESTART
      yield "whole answer"
    })

    const events = (await (await POST(post({ ...valid, stream: true }))).text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))

    expect(events.map((e) => e.text ?? e.type)).toEqual(["half", "reset", "whole answer", "done"])
    expect(JSON.parse(vi.mocked(RedisCacheManager.saveRaw).mock.calls[0][1]).response).toBe("whole answer")
  })

  it("times the first streamed token", async () => {
    await (await POST(post({ ...valid, stream: true }))).text()

    const record = vi.mocked(recordAnswer).mock.calls[0][0]
    expect(record.timings?.firstTokenMs).toBeGreaterThanOrEqual(record.timings!.contextMs!)
    expect(record.latencyMs).toBeGreaterThanOrEqual(record.timings!.firstTokenMs!)
  })

  it("never streams a refusal — errors stay on the JSON envelope", async () => {
    vi.mocked(RateLimiter.check).mockResolvedValue({ ...rateLimit, allowed: false })

    const res = await POST(post({ ...valid, stream: true }))
    expect(res.headers.get("content-type")).toContain("application/json")
    expect((await res.json()).code).toBe("rate_limited")
  })

  it("leaves the non-streaming envelope unchanged", async () => {
    const res = await POST(post(valid))
    expect(res.headers.get("content-type")).toContain("application/json")
    expect(Object.keys(await res.json()).sort()).toEqual(
      ["conversationId", "rateLimit", "requestId", "response", "success", "usage"]
    )
  })
})

describe("POST /api/gemini — answer cache", () => {
  const cached = JSON.stringify({
    response: "a cached answer",
    usage: { estimatedPromptTokens: 10, truncated: false, historyTurns: 0, retrieval: { used: false } },
  })

  it("serves a repeat question without calling the model", async () => {
    vi.mocked(RedisCacheManager.getRaw).mockResolvedValue(cached)

    const body = await (await POST(post(valid))).json()

    expect(body.response).toBe("a cached answer")
    expect(body.cached).toBe(true)
    expect(generateWithFallback).not.toHaveBeenCalled()
  })

  it("does not charge quota for a cache hit", async () => {
    vi.mocked(RedisCacheManager.getRaw).mockResolvedValue(cached)

    await POST(post(valid))

    expect(RateLimiter.reserve).not.toHaveBeenCalled()
  })

  it("stores an answer it had to generate", async () => {
    await POST(post(valid))

    expect(RedisCacheManager.saveRaw).toHaveBeenCalledOnce()
    const [key, value] = vi.mocked(RedisCacheManager.saveRaw).mock.calls[0]
    expect(key).toMatch(/^answer:v1:owner:name:/)
    expect(JSON.parse(value).response).toBe("a grounded answer")
  })

  it("never caches a follow-up", async () => {
    // The same words mean different things after different history.
    await POST(post({ ...valid, history: [{ role: "user", content: "earlier" }] }))

    expect(RedisCacheManager.getRaw).not.toHaveBeenCalled()
    expect(RedisCacheManager.saveRaw).not.toHaveBeenCalled()
  })

  it("never caches a file-scoped question", async () => {
    await POST(post({ ...valid, filePath: "a.ts", fetchOnlyCurrentFile: true }))

    expect(RedisCacheManager.saveRaw).not.toHaveBeenCalled()
  })

  it("falls back to generating when the cached entry is corrupt", async () => {
    vi.mocked(RedisCacheManager.getRaw).mockResolvedValue("{not json")

    const body = await (await POST(post(valid))).json()

    expect(body.response).toBe("a grounded answer")
  })

  it("replays a cached answer as NDJSON when streaming was requested", async () => {
    // A streaming client must not need a special case for a cache hit.
    vi.mocked(RedisCacheManager.getRaw).mockResolvedValue(cached)

    const res = await POST(post({ ...valid, stream: true }))
    expect(res.headers.get("content-type")).toContain("x-ndjson")

    const events = (await res.text())
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    expect(events[0]).toEqual({ type: "chunk", text: "a cached answer" })
    expect(events.at(-1).type).toBe("done")
  })

  it("caches an answer that was streamed", async () => {
    // Otherwise whether a question is billed twice depends on the transport.
    // The stream must be drained first — `start()` runs as the body is read.
    await (await POST(post({ ...valid, stream: true }))).text()

    expect(RedisCacheManager.saveRaw).toHaveBeenCalledOnce()
    expect(JSON.parse(vi.mocked(RedisCacheManager.saveRaw).mock.calls[0][1]).response).toBe(
      "partial answer"
    )
  })
})

describe("POST /api/gemini — request correlation", () => {
  it("returns an id on the success envelope and header", async () => {
    const res = await POST(post(valid))
    const body = await res.json()

    expect(body.requestId).toEqual(expect.any(String))
    expect(res.headers.get("x-request-id")).toBe(body.requestId)
  })

  it("returns an id on a refusal too", async () => {
    const res = await POST(post({ query: "hi" }))
    expect((await res.json()).requestId).toEqual(expect.any(String))
  })

  it("adopts a caller-supplied id so one identifier spans the hop", async () => {
    const req = new Request("http://localhost/api/gemini", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-request-id": "trace-abc123" },
      body: JSON.stringify(valid),
    })

    expect((await (await POST(req)).json()).requestId).toBe("trace-abc123")
  })

  it("rejects an unreasonable caller id rather than logging it", async () => {
    const req = new Request("http://localhost/api/gemini", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-request-id": "x".repeat(500) },
      body: JSON.stringify(valid),
    })

    expect((await (await POST(req)).json()).requestId).not.toContain("xxxx")
  })
})
