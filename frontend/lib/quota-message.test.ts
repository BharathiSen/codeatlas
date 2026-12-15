import { describe, expect, it } from "vitest"
import { describeRefusal, signInWouldHelp } from "./quota-message"

const now = new Date(2026, 11, 15, 20, 30)
const later = Math.floor(new Date(2026, 11, 15, 22, 0).getTime() / 1000)
const tomorrow = Math.floor(new Date(2026, 11, 16, 8, 7).getTime() / 1000)

describe("describeRefusal", () => {
  it("gives the reset in local time and offers sign-in to an anonymous visitor", () => {
    const text = describeRefusal(
      { code: "rate_limited", details: { signedIn: false, rateLimit: { limit: 20, resetAt: later } } },
      now
    )
    expect(text).toMatch(/^You've used all 20 AI requests for today\. The limit resets at .+\./)
    expect(text).not.toMatch(/tomorrow/)
    expect(text).toMatch(/Sign in with GitHub/)
  })

  it("says tomorrow for a reset on the next day, and no sign-in hint when signed in", () => {
    const text = describeRefusal(
      { code: "rate_limited", details: { signedIn: true, rateLimit: { limit: 100, resetAt: tomorrow } } },
      now
    )
    expect(text).toMatch(/all 100 .* tomorrow\.$/)
    expect(text).not.toMatch(/Sign in/)
  })

  it("explains a paused quota service and passes other errors through", () => {
    expect(describeRefusal({ code: "quota_unavailable" })).toMatch(/paused/)
    expect(describeRefusal({ code: "upstream_error", error: "The AI model is overloaded." })).toBe(
      "The AI model is overloaded."
    )
  })
})

describe("signInWouldHelp", () => {
  it("is true only for an anonymous daily-limit refusal", () => {
    expect(signInWouldHelp({ code: "rate_limited", details: { signedIn: false } })).toBe(true)
    expect(signInWouldHelp({ code: "rate_limited", details: { signedIn: true } })).toBe(false)
    expect(signInWouldHelp({ code: "upstream_error" })).toBe(false)
  })
})
