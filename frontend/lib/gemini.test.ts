import { beforeEach, describe, expect, it, vi } from "vitest"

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
