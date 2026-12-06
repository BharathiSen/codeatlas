import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { GET } from "./route"

/*
 * The landing page decides "ready" from this response, so its shape is a
 * contract: a partial index must not read as a finished one, and an unreachable
 * backend must read as unavailable rather than as an error.
 */

function status(username = "expressjs", repo = "cors") {
  return GET(new NextRequest(`http://localhost/api/index-status?username=${username}&repo=${repo}`))
}

function backendAnswers(data: unknown) {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ success: true, data })))
}

describe("GET /api/index-status", () => {
  beforeEach(() => {
    vi.stubEnv("GITINGEST_API_URL", "http://backend.test")
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it("passes embedding progress through while an index is being built", async () => {
    backendAnswers({ chunks: 64, indexed: false, available: true, progress: { done: 64, total: 331 } })

    const body = await (await status()).json()

    expect(body.data).toEqual({
      indexed: false,
      chunks: 64,
      available: true,
      progress: { done: 64, total: 331 },
    })
  })

  it("omits progress once the index is complete", async () => {
    backendAnswers({ chunks: 331, indexed: true, available: true })

    const body = await (await status()).json()

    expect(body.data).toEqual({ indexed: true, chunks: 331, available: true })
  })

  it("reports an unreachable backend as unavailable, not as a failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNREFUSED") }))

    const response = await status()
    const body = await response.json()

    expect(response.status).toBe(200)
    expect(body.data).toEqual({ indexed: false, chunks: 0, available: false })
  })

  it("rejects an invalid repository name before calling the backend", async () => {
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)

    const response = await status("..", "cors")

    expect(response.status).toBe(400)
    expect(fetch).not.toHaveBeenCalled()
  })
})
