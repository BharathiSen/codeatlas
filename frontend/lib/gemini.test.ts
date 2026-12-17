import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const calls: string[] = []
const failing = new Set<string>()
/** Per-call stream behaviour, in order: text to yield, then optionally an error to throw. */
const streams: Array<{ text?: string[]; error?: string; freeze?: boolean }> = []
/** The abort signal each streaming request was given. */
const signals: AbortSignal[] = []

vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    constructor(private key: string) {}
    getGenerativeModel({ model }: { model: string }) {
      const id = `${this.key}/${model}`
      return {
        generateContentStream: async (_request: unknown, options?: { signal?: AbortSignal }) => {
          calls.push(id)
          if (options?.signal) signals.push(options.signal)
          const { text = [], error, freeze } = streams.shift() ?? { text: [`answer from ${id}`] }
          return {
            response: error ? Promise.reject(new Error(error)) : Promise.resolve({}),
            stream: (async function* () {
              for (const t of text) yield { text: () => t }
              if (error) throw new Error(error)
              if (freeze) await new Promise(() => {})
            })(),
          }
        },
        generateContent: async () => {
          calls.push(id)
          if (failing.has(id)) throw new Error("[503 ] This model is currently experiencing high demand.")
          return { response: { text: () => `answer from ${id}` } }
        },
      }
    }
  },
}))

// The module reads its keys and models at import, so they are set before it loads.
vi.hoisted(() => {
  process.env.GEMINI_API_KEY = "k1"
  process.env.GEMINI_API_KEY_SECONDARY = "k2"
  process.env.GEMINI_MODEL = "lite"
  process.env.GEMINI_FALLBACK_MODEL = "flash"
})

import { describeGenerationFailure, generateWithFallback, RESTART, streamWithFallback } from "./gemini"

const fast = { retryDelayMs: 0, firstTextTimeoutMs: 40, stallTimeoutMs: 40 }

/** Everything the stream yielded, plus the error it ended with, if any. */
async function collect() {
  const events: Array<string | typeof RESTART> = []
  try {
    for await (const event of streamWithFallback("q", fast)) events.push(event)
  } catch (error) {
    return { events, error: (error as Error).message }
  }
  return { events, error: null }
}

beforeEach(() => {
  calls.length = 0
  failing.clear()
  streams.length = 0
  signals.length = 0
})

describe("generateWithFallback", () => {
  it("answers from the primary key when it works", async () => {
    expect(await generateWithFallback("q")).toBe("answer from k1/lite")
    expect(calls).toEqual(["k1/lite"])
  })

  it("moves to another model when both keys report the model overloaded", async () => {
    failing.add("k1/lite").add("k2/lite")
    expect(await generateWithFallback("q")).toBe("answer from k1/flash")
    expect(calls).toEqual(["k1/lite", "k2/lite", "k1/flash"])
  })

  it("reports every attempt when all of them fail", async () => {
    failing.add("k1/lite").add("k2/lite").add("k1/flash")
    await expect(generateWithFallback("q", fast)).rejects.toThrow(/primary key.*secondary key.*fallback model flash/)
    expect(calls).toHaveLength(6) // two rounds of three
  })
})

describe("streamWithFallback", () => {
  const overloaded = { error: "[503 ] This model is currently experiencing high demand." }

  it("streams from the primary key when it works", async () => {
    expect(await collect()).toEqual({ events: ["answer from k1/lite"], error: null })
  })

  it("moves on when a stream opens and then fails before any text", async () => {
    streams.push(overloaded)
    expect(await collect()).toEqual({ events: ["answer from k2/lite"], error: null })
  })

  it("tries the whole list once more after a pause", async () => {
    streams.push(overloaded, overloaded, overloaded)
    expect(await collect()).toEqual({ events: ["answer from k1/lite"], error: null })
    expect(calls).toEqual(["k1/lite", "k2/lite", "k1/flash", "k1/lite"])
  })

  it("gives up after the second round", async () => {
    streams.push(...Array(6).fill(overloaded))
    const result = await collect()
    expect(result.events).toEqual([])
    expect(result.error).toMatch(/Every attempt failed/)
    expect(calls).toHaveLength(6)
  })

  it("regenerates, starting from the main model, when a stream dies mid-answer", async () => {
    streams.push({ text: ["half"], error: "Error reading from the stream" }, { text: ["whole ", "answer"] })
    expect(await collect()).toEqual({ events: ["half", RESTART, "whole ", "answer"], error: null })
    expect(calls).toEqual(["k1/lite", "k1/lite"])
  })

  it("gives the regeneration every key and model", async () => {
    streams.push({ text: ["half"], error: "dropped" }, overloaded, overloaded)
    expect(await collect()).toEqual({ events: ["half", RESTART, "answer from k1/flash"], error: null })
    expect(calls).toEqual(["k1/lite", "k1/lite", "k2/lite", "k1/flash"])
  })

  it("discards a replacement that also dies part-way, and tries the next one", async () => {
    streams.push({ text: ["half"], error: "dropped" }, { text: ["another half"], error: "dropped again" })
    expect(await collect()).toEqual({ events: ["half", RESTART, "answer from k2/lite"], error: null })
  })

  it("does not ask for the partial text to be cleared if no replacement completes", async () => {
    streams.push({ text: ["half"], error: "dropped" }, ...Array(6).fill(overloaded))
    const result = await collect()
    expect(result.events).toEqual(["half"])
    expect(result.error).toMatch(/Every attempt failed.*high demand/)
    expect(calls).toHaveLength(7)
  })

  it("does not retry a replacement the model blocks", async () => {
    streams.push({ text: ["half"], error: "dropped" }, { error: "Candidate was blocked due to RECITATION" })
    expect((await collect()).error).toBe("Candidate was blocked due to RECITATION")
    expect(calls).toHaveLength(2)
  })

  it("starts no new attempt once the time budget is spent", async () => {
    streams.push(...Array(6).fill({ freeze: true }))
    const events: unknown[] = []
    const run = async () => {
      for await (const event of streamWithFallback("q", { ...fast, deadlineMs: 60 })) events.push(event)
    }
    await expect(run()).rejects.toThrow(/Every attempt failed/)
    expect(calls.length).toBeLessThan(4)
  }, 2_000)

  it("moves on when a stream opens and then sends nothing", async () => {
    streams.push({ freeze: true })
    expect(await collect()).toEqual({ events: ["answer from k2/lite"], error: null })
  }, 2_000)

  it("regenerates when a stream goes silent mid-answer", async () => {
    streams.push({ text: ["half"], freeze: true }, { text: ["whole answer"] })
    expect(await collect()).toEqual({ events: ["half", RESTART, "whole answer"], error: null })
    expect(calls).toEqual(["k1/lite", "k1/lite"])
  }, 2_000)

  it("gives up, rather than hanging, when the replacement goes silent too", async () => {
    streams.push({ text: ["half"], freeze: true }, ...Array(6).fill({ freeze: true }))
    const result = await collect()
    expect(result.events).toEqual(["half"])
    expect(result.error).toMatch(/No text from the model/)
  }, 2_000)

  it("cancels the request behind a stream it has given up on", async () => {
    streams.push({ text: ["half"], freeze: true }, { text: ["whole answer"] })
    await collect()
    expect(signals).toHaveLength(2)
    expect(signals[0].aborted).toBe(true)
  }, 2_000)

  it.each(["RECITATION", "SAFETY"])("never retries an answer stopped for %s", async (reason) => {
    streams.push({ error: `Candidate was blocked due to ${reason}` })
    expect((await collect()).error).toBe(`Candidate was blocked due to ${reason}`)
    expect(calls).toHaveLength(1)
  })
})

describe("describeGenerationFailure", () => {
  it.each([
    ["[429 ] Resource has been exhausted (e.g. check quota).", "upstream_rate_limited", 503],
    ["[503 ] This model is currently experiencing high demand.", "upstream_error", 503],
    ["Candidate was blocked due to RECITATION", "generation_failed", 500],
    ["Candidate was blocked due to SAFETY", "generation_failed", 500],
    ["socket hang up", "generation_failed", 500],
  ])("maps %s", (message, code, status) => {
    const failure = describeGenerationFailure(message)
    expect(failure).toMatchObject({ code, status })
    expect(failure.error).not.toMatch(/GoogleGenerativeAI|https?:/)
  })
})

describe("Groq, first, with Gemini as the backup", () => {
  const groqCalls: Array<{ url: string; auth: string; body: Record<string, unknown> }> = []
  /** Per-call reply, in order; once empty, Groq answers normally. */
  const groqReplies: Array<{ status?: number; text?: string[] }> = []

  const sse = (texts: string[]) =>
    new Response(
      [...texts.map((t) => `data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\n`), "data: [DONE]\n\n"].join(""),
      { headers: { "content-type": "text/event-stream" } }
    )

  beforeEach(() => {
    groqCalls.length = 0
    groqReplies.length = 0
    process.env.GROQ_API_KEY = "gk"
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      groqCalls.push({ url, auth: new Headers(init.headers).get("authorization") ?? "", body })
      calls.push(`groq/${body.model}`)
      const { status = 200, text = ["groq ", "answer"] } = groqReplies.shift() ?? {}
      if (status !== 200) return new Response('{"error":{"message":"Rate limit reached"}}', { status })
      return body.stream
        ? sse(text)
        : Response.json({ choices: [{ message: { content: text.join("") } }] })
    })
  })

  afterEach(() => {
    delete process.env.GROQ_API_KEY
    vi.unstubAllGlobals()
  })

  it("answers first, before any Gemini call", async () => {
    expect(await generateWithFallback("q")).toBe("groq answer")
    expect(calls).toEqual(["groq/openai/gpt-oss-120b"])
    expect(groqCalls[0].url).toBe("https://api.groq.com/openai/v1/chat/completions")
    expect(groqCalls[0].auth).toBe("Bearer gk")
    expect(groqCalls[0].body).toMatchObject({
      messages: [{ role: "user", content: "q" }],
      reasoning_effort: "low",
      include_reasoning: false,
    })
  })

  it("hands over to Gemini when Groq refuses, such as at its free limit", async () => {
    groqReplies.push({ status: 429 })
    expect(await generateWithFallback("q")).toBe("answer from k1/lite")
    expect(calls).toEqual(["groq/openai/gpt-oss-120b", "k1/lite"])
  })

  it("streams its answer", async () => {
    expect(await collect()).toEqual({ events: ["groq ", "answer"], error: null })
    expect(groqCalls[0].body.stream).toBe(true)
  })

  it("streams Gemini's answer when Groq refuses", async () => {
    groqReplies.push({ status: 429 })
    expect(await collect()).toEqual({ events: ["answer from k1/lite"], error: null })
  })

  it("keeps the request inside the free tier's per-minute token limit", async () => {
    await generateWithFallback("x".repeat(14_000), { maxOutputTokens: 2048 })
    // ~4,000 prompt tokens at 3.5 characters each leaves ~4,000 of 8,000; capped at the 2,048 asked for.
    expect(groqCalls[0].body.max_completion_tokens).toBe(2048)
    groqCalls.length = 0
    await generateWithFallback("x".repeat(21_000), { maxOutputTokens: 2048 })
    expect(groqCalls[0].body.max_completion_tokens).toBe(2000)
  })

  it("is skipped for a prompt too large for it, without a request", async () => {
    expect(await generateWithFallback("x".repeat(30_000))).toBe("answer from k1/lite")
    expect(groqCalls).toHaveLength(0)
  })

  it("reports Groq's own refusal among the failures", async () => {
    failing.add("k1/lite").add("k2/lite").add("k1/flash")
    groqReplies.push({ status: 429 }, { status: 429 })
    await expect(generateWithFallback("q")).rejects.toThrow(/Groq.*429.*Rate limit reached/)
  })

  it("is never tried without a key", async () => {
    delete process.env.GROQ_API_KEY
    expect(await generateWithFallback("q")).toBe("answer from k1/lite")
    expect(groqCalls).toHaveLength(0)
  })
})

describe("reporting which model answered", () => {
  afterEach(() => {
    delete process.env.GROQ_API_KEY
    vi.unstubAllGlobals()
  })

  it("names the Gemini attempt that answered", async () => {
    failing.add("k1/lite").add("k2/lite")
    const answered: unknown[] = []
    await generateWithFallback("q", { onAnswer: (who) => answered.push(who) })
    expect(answered).toEqual([{ provider: "gemini", model: "flash" }])
  })

  it("names Groq when it answers a stream", async () => {
    process.env.GROQ_API_KEY = "gk"
    vi.stubGlobal("fetch", async () =>
      new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\ndata: [DONE]\n\n`)
    )
    const answered: unknown[] = []
    for await (const _ of streamWithFallback("q", { ...fast, onAnswer: (who) => answered.push(who) })) void _
    expect(answered).toEqual([{ provider: "groq", model: "openai/gpt-oss-120b" }])
  })

  it("names the replacement when an answer is regenerated", async () => {
    streams.push({ text: ["half"], error: "dropped" }, { error: "[503 ] high demand" })
    const answered: unknown[] = []
    for await (const _ of streamWithFallback("q", { ...fast, onAnswer: (who) => answered.push(who) })) void _
    expect(answered).toEqual([
      { provider: "gemini", model: "lite" },
      { provider: "gemini", model: "lite" },
    ])
  })
})
