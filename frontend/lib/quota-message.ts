/**
 * Visitor-facing wording for a refused AI request, shared by the chat and the
 * Insights panel so the two never disagree about the limit.
 */

export interface RefusalBody {
  code?: string
  error?: string
  details?: {
    /** Present on `rate_limited`; false means a larger signed-in budget exists. */
    signedIn?: boolean
    rateLimit?: { limit?: number; resetAt?: number }
  }
}

/** Hours and minutes in the visitor's own locale and time zone. */
export const clockTime = (date: Date = new Date()) =>
  date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })

/** True when the refusal is the daily limit and signing in would raise it. */
export function signInWouldHelp(body: RefusalBody): boolean {
  return body.code === "rate_limited" && body.details?.signedIn === false
}

/**
 * The server's own sentence carries no clock time (its zone is UTC), so the
 * reset time is formatted here from `resetAt`, in the visitor's zone.
 */
export function describeRefusal(body: RefusalBody, now: Date = new Date()): string {
  const rateLimit = body.details?.rateLimit
  if (body.code === "rate_limited" && rateLimit?.resetAt) {
    const all = rateLimit.limit ? `all ${rateLimit.limit}` : "all your"
    const reset = new Date(rateLimit.resetAt * 1000)
    // The window is a rolling day, so the reset is often tomorrow at an earlier clock time.
    const day = reset.toDateString() === now.toDateString() ? "" : " tomorrow"
    const hint = signInWouldHelp(body) ? " Sign in with GitHub for a larger daily limit." : ""
    return `You've used ${all} AI requests for today. The limit resets at ${clockTime(reset)}${day}.${hint}`
  }
  if (body.code === "quota_unavailable") {
    return "AI requests are paused for a moment because the quota service can't be reached. Please try again shortly."
  }
  return body.error || "The request could not be completed. Please try again."
}
