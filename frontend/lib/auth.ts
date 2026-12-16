import NextAuth from "next-auth"
import GitHub from "next-auth/providers/github"
import { getClientIP } from "./rate-limiter"
import { SESSION_MAX_AGE_SECONDS } from "./session-expiry"

/**
 * GitHub sign-in.
 *
 * Identity exists here for one reason: to give the quota a subject. Anonymous
 * callers share an IP-derived bucket, which is coarse — shared NATs collide, and
 * behind an untrusted proxy every caller lands in the same bucket by design.
 * A signed-in user gets their own budget, which is both fairer and enforceable.
 *
 * Sessions are JWT-backed rather than database-backed: there is no database yet,
 * and a signed cookie carries everything the quota needs (a stable subject id).
 * When persistence lands, swap the strategy — the rest of the app only ever
 * asks for `quotaSubject`.
 */
/**
 * Whether sign-in can actually work.
 *
 * Both the UI control and the `/api/auth/*` handlers consult this. Without it,
 * an unconfigured deployment still mounts the auth routes and every one of them
 * answers 500 — an endpoint that exists only to fail is worse than one that does
 * not exist.
 */
export function isAuthConfigured(): boolean {
  return Boolean(process.env.AUTH_GITHUB_ID && process.env.AUTH_GITHUB_SECRET)
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [
    GitHub({
      // Read-only: CodeAtlas never writes to a repository, so it asks for
      // nothing beyond the public profile GitHub grants by default.
      authorization: { params: { scope: "read:user" } },
    }),
  ],

  /**
   * Auth.js refuses to serve a request whose Host header it does not trust,
   * because that header decides where the OAuth callback is sent — an attacker
   * who controls it can redirect the code to themselves. It only trusts hosts
   * automatically on Vercel, so a self-hosted deployment must say so.
   *
   * Development is trusted outright: the host is localhost and the alternative
   * is that every auth route answers 500 out of the box, which is how this was
   * found. Production must opt in explicitly with `AUTH_TRUST_HOST=true` (behind
   * a proxy you control) or pin the origin with `AUTH_URL`.
   */
  trustHost:
    process.env.NODE_ENV !== "production" ||
    process.env.AUTH_TRUST_HOST === "true" ||
    Boolean(process.env.AUTH_URL),

  /*
   * An hour from sign-in. The default (30 days) meant a browser that had signed in
   * once stayed signed in indefinitely. Pages read the session with `auth()`,
   * which cannot rewrite the cookie, so the hour is not extended by use. When it
   * ends, the middleware sends the visitor back to the sign-in page once.
   */
  session: { strategy: "jwt", maxAge: SESSION_MAX_AGE_SECONDS },

  callbacks: {
    async jwt({ token, profile }) {
      // Persist the GitHub numeric id: it is stable across username changes,
      // which a login is not.
      if (profile?.id) token.githubId = String(profile.id)
      return token
    },

    async session({ session, token }) {
      if (session.user) {
        session.user.id = (token.githubId as string) ?? token.sub ?? ""
      }
      return session
    },
  },

  pages: {
    /*
     * A page of our own before GitHub's. GitHub skips its consent screen for an
     * account that has authorised the app before, so a navbar button that went
     * straight to GitHub signed people in with no visible step at all. Errors
     * land on the same page, worded for a visitor rather than as Auth.js's code.
     */
    signIn: "/signin",
    error: "/signin",
  },
})

/**
 * Where to send someone after signing in: a path on this site, or `/`.
 *
 * The value arrives in a query string, so anything that is not a plain local
 * path — `https://evil.example`, `//evil.example`, `/\\evil.example` — is
 * refused rather than trusted: an open redirect after sign-in is a phishing aid.
 */
export function safeReturnPath(value: string | undefined | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/"
  if (value === "/signin" || value.startsWith("/signin?")) return "/"
  return value
}

/** Quota bucket for a signed-in user. Namespaced so it cannot collide with an IP. */
export function userQuotaSubject(userId: string): string {
  return `user:${userId}`
}

/** Quota bucket for an anonymous caller. */
export function ipQuotaSubject(ip: string): string {
  return `ip:${ip}`
}

/**
 * Resolve the quota subject for a request: the signed-in user if there is one,
 * otherwise the caller's address.
 *
 * Every paid route calls this, so the bucket is derived identically everywhere —
 * the quickest way to leak free requests is two routes disagreeing about who the
 * caller is.
 */
export async function getQuotaSubject(req: Request): Promise<string> {
  try {
    const session = await auth()
    if (session?.user?.id) return userQuotaSubject(session.user.id)
  } catch {
    // A misconfigured or unreachable auth provider must not open the quota;
    // fall through to the anonymous bucket rather than to no bucket.
  }
  return ipQuotaSubject(getClientIP(req))
}
