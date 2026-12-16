import { describe, expect, it } from "vitest"
import { decideExpiry, hasSessionCookie, RETURNING_COOKIE } from "./session-expiry"

describe("hasSessionCookie", () => {
  it("recognises the plain, secure and chunked Auth.js cookies", () => {
    expect(hasSessionCookie(["authjs.session-token"])).toBe(true)
    expect(hasSessionCookie(["__Secure-authjs.session-token"])).toBe(true)
    expect(hasSessionCookie(["__Secure-authjs.session-token.0"])).toBe(true)
    expect(hasSessionCookie(["authjs.csrf-token", "authjs.callback-url"])).toBe(false)
  })
})

describe("decideExpiry", () => {
  it("marks a signed-in browser once", () => {
    expect(decideExpiry(["authjs.session-token"], "/")).toEqual({ action: "mark" })
    expect(decideExpiry(["authjs.session-token", RETURNING_COOKIE], "/")).toEqual({ action: "none" })
  })

  it("never redirects a visitor who has not signed in", () => {
    expect(decideExpiry([], "/expressjs/cors")).toEqual({ action: "none" })
  })

  it("sends a browser whose session ran out to sign-in, keeping where it was going", () => {
    expect(decideExpiry([RETURNING_COOKIE], "/expressjs/cors?file=lib%2Findex.js")).toEqual({
      action: "expired",
      signInUrl: "/signin?callbackUrl=%2Fexpressjs%2Fcors%3Ffile%3Dlib%252Findex.js&expired=1",
    })
    expect(decideExpiry([RETURNING_COOKIE], "/")).toEqual({ action: "expired", signInUrl: "/signin?expired=1" })
  })
})
