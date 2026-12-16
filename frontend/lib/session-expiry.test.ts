import { describe, expect, it } from "vitest"
import { config } from "../middleware"
import { decideExpiry, hasSessionCookie, isPageLoad, RETURNING_COOKIE } from "./session-expiry"

describe("hasSessionCookie", () => {
  it("recognises the plain, secure and chunked Auth.js cookies", () => {
    expect(hasSessionCookie(["authjs.session-token"])).toBe(true)
    expect(hasSessionCookie(["__Secure-authjs.session-token"])).toBe(true)
    expect(hasSessionCookie(["__Secure-authjs.session-token.0"])).toBe(true)
    expect(hasSessionCookie(["authjs.csrf-token", "authjs.callback-url"])).toBe(false)
  })
})

describe("isPageLoad", () => {
  it("accepts a document navigation, or a request for HTML from an older browser", () => {
    expect(isPageLoad(new Headers({ "sec-fetch-dest": "document" }))).toBe(true)
    expect(isPageLoad(new Headers({ accept: "text/html,application/xhtml+xml" }))).toBe(true)
  })

  it("rejects router prefetches and browser prefetches — they would spend the marker", () => {
    expect(isPageLoad(new Headers({ "sec-fetch-dest": "empty", accept: "*/*" }))).toBe(false)
    expect(isPageLoad(new Headers({ "sec-fetch-dest": "document", "sec-purpose": "prefetch" }))).toBe(false)
    expect(isPageLoad(new Headers({ accept: "*/*" }))).toBe(false)
  })
})

describe("middleware matcher", () => {
  const matches = (path: string) => new RegExp(`^${config.matcher[0]}$`).test(path)

  it("covers pages, including repositories with a dot in the name", () => {
    for (const path of ["/", "/stats", "/expressjs", "/expressjs/cors", "/chartjs/Chart.js", "/vercel/next.js"]) {
      expect(matches(path), path).toBe(true)
    }
  })

  it("skips root files, assets, the API and the sign-in page", () => {
    for (const path of ["/logo.svg", "/robots.txt", "/sitemap.xml", "/favicon.ico", "/_next/static/a.js", "/_vercel/insights/script.js", "/api/gemini", "/signin"]) {
      expect(matches(path), path).toBe(false)
    }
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
