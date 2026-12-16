import { NextResponse, type NextRequest } from "next/server"
import {
  decideExpiry,
  isPageLoad,
  RETURNING_COOKIE,
  RETURNING_COOKIE_MAX_AGE_SECONDS,
} from "@/lib/session-expiry"

/*
 * Notices an expired session. The session cookie lasts an hour (lib/auth.ts); a
 * second, longer-lived marker records that this browser had one. Marker without
 * session means it ran out, so the visitor gets the sign-in page — which offers
 * GitHub or carrying on without an account — once. Visitors who never signed in
 * have no marker and are never redirected.
 */
export function middleware(request: NextRequest) {
  // Background fetches are not visits; redirecting one would spend the marker unseen.
  if (!isPageLoad(request.headers)) return NextResponse.next()

  const { pathname, search } = request.nextUrl
  const decision = decideExpiry(
    request.cookies.getAll().map((cookie) => cookie.name),
    `${pathname}${search}`
  )

  if (decision.action === "mark") {
    const response = NextResponse.next()
    response.cookies.set(RETURNING_COOKIE, "1", {
      maxAge: RETURNING_COOKIE_MAX_AGE_SECONDS,
      httpOnly: true,
      sameSite: "lax",
      secure: request.nextUrl.protocol === "https:",
      path: "/",
    })
    return response
  }

  if (decision.action === "expired") {
    const response = NextResponse.redirect(new URL(decision.signInUrl, request.url))
    response.cookies.delete(RETURNING_COOKIE)
    return response
  }

  return NextResponse.next()
}

export const config = {
  /*
   * Pages only: not the API, Next's or Vercel's assets, the sign-in page, or a file
   * at the root (logo.svg, robots.txt). A dot further down is a repository name —
   * chartjs/Chart.js — and GitHub usernames cannot contain one.
   */
  matcher: ["/((?!api/|_next/|_vercel/|signin|opengraph-image|[^/]*\\.[^/]*$).*)"],
}
