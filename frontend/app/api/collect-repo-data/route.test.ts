import { beforeEach, describe, expect, it, vi } from "vitest"

const cached = { summary: "s", tree: "lib/", content: "module.exports = cors", files: [] }

vi.mock("@/lib/redis-cache-manager", () => ({
  RedisCacheManager: {
    getFromCache: vi.fn(async () => cached),
    saveToCache: vi.fn(async () => undefined),
  },
}))

vi.mock("@/lib/retrieval", () => ({
  indexRepository: vi.fn(async () => ({ indexed: 0, skipped: 3 })),
}))

// `after` defers work past the response; run it inline so the test can see it.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => Promise<void>) => void task(),
}))

import type { NextRequest } from "next/server"
import { POST } from "./route"
import { indexRepository } from "@/lib/retrieval"

const post = (body: unknown) =>
  new Request("http://localhost/api/collect-repo-data", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest

beforeEach(() => {
  vi.clearAllMocks()
  process.env.GITINGEST_API_URL = "http://ingest.test"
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

    expect(indexRepository).toHaveBeenCalledWith("expressjs", "cors", cached.content)
  })
})
