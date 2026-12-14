import { beforeEach, describe, expect, it, vi } from "vitest"

const calls: string[] = []
const failing = new Set<string>()

vi.mock("@google/generative-ai", () => ({
  GoogleGenerativeAI: class {
    constructor(private key: string) {}
    getGenerativeModel({ model }: { model: string }) {
      const id = `${this.key}/${model}`
      return {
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

import { describeGenerationFailure, generateWithFallback } from "./gemini"

beforeEach(() => {
  calls.length = 0
  failing.clear()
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
    await expect(generateWithFallback("q")).rejects.toThrow(/primary key.*secondary key.*fallback model flash/)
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
