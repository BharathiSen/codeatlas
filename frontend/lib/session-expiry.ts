/**
 * Sessions last an hour; a visitor who had signed in is shown the sign-in page
 * again once theirs has gone.
 *
 * Shared by the middleware (edge runtime, so nothing here may import Auth.js)
 * and the sign-out action, which clears the marker so choosing to sign out is
 * not answered with a sign-in prompt.
 */

/** Session lifetime, from sign-in. */
export const SESSION_MAX_AGE_SECONDS = 60 * 60

/** Set while a session exists; outlives it so its expiry can be noticed. */
export const RETURNING_COOKIE = "ca_signed_in_before"
export const RETURNING_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60

/** Auth.js session cookie names; large tokens are split into `.0`, `.1`, … */
const SESSION_COOKIE_PREFIXES = ["authjs.session-token", "__Secure-authjs.session-token"]

export function hasSessionCookie(cookieNames: string[]): boolean {
  return cookieNames.some((name) => SESSION_COOKIE_PREFIXES.some((prefix) => name === prefix || name.startsWith(`${prefix}.`)))
}

/**
 * Whether a request is the browser loading a page, as opposed to fetching one in
 * the background. Next prefetches links it can see, and strips its own
 * `next-router-prefetch` header before middleware runs, so the browser's
 * `Sec-Fetch-Dest` is what tells them apart. Browsers too old to send it are
 * recognised by asking for HTML.
 */
export function isPageLoad(headers: Headers): boolean {
  if (headers.get("sec-purpose")?.includes("prefetch") || headers.get("purpose") === "prefetch") return false
  const destination = headers.get("sec-fetch-dest")
  if (destination) return destination === "document"
  return headers.get("accept")?.includes("text/html") ?? false
}

export type ExpiryDecision =
  | { action: "mark" } // signed in, marker missing: set it
  | { action: "expired"; signInUrl: string } // marker without a session: send to sign-in
  | { action: "none" }

/**
 * What the middleware does for one page request. `returnTo` is the path and
 * query the visitor asked for, so signing in (or not) lands them back on it.
 */
export function decideExpiry(cookieNames: string[], returnTo: string): ExpiryDecision {
  const signedIn = hasSessionCookie(cookieNames)
  const returning = cookieNames.includes(RETURNING_COOKIE)
  if (signedIn) return returning ? { action: "none" } : { action: "mark" }
  if (!returning) return { action: "none" }
  const query = returnTo && returnTo !== "/" ? `callbackUrl=${encodeURIComponent(returnTo)}&` : ""
  return { action: "expired", signInUrl: `/signin?${query}expired=1` }
}
