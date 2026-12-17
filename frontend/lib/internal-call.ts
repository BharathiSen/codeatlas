/**
 * Identity for calls this app makes to its own API routes.
 *
 * A server-side fetch arrives from the server's address with no session cookie,
 * so a per-caller limit would put every visitor in one bucket. The original
 * caller's quota subject is forwarded instead, and believed only alongside the
 * service token, which never leaves the server.
 */
const SUBJECT_HEADER = 'x-quota-subject'
const TOKEN_HEADER = 'x-service-token'

/**
 * The service token, trimmed. A header value loses surrounding whitespace in
 * transit, so a token pasted with a trailing newline still works on outgoing
 * calls but never matches an incoming header unless trimmed here too.
 */
function serviceToken(): string {
  return (process.env.INGEST_SERVICE_TOKEN ?? '').trim()
}

export function internalCallHeaders(subject: string): Record<string, string> {
  const token = serviceToken()
  return token ? { [TOKEN_HEADER]: token, [SUBJECT_HEADER]: subject } : {}
}

/** The forwarded subject, or null when the request is not a trusted internal call. */
export function forwardedSubject(req: Request): string | null {
  const token = serviceToken()
  if (!token || req.headers.get(TOKEN_HEADER) !== token) return null
  return req.headers.get(SUBJECT_HEADER)
}
