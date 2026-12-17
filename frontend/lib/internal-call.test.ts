import { afterEach, describe, expect, it } from "vitest"
import { forwardedSubject, internalCallHeaders } from "./internal-call"

const request = (headers: Record<string, string>) => new Request("http://localhost/api/insights", { headers })

describe("internal calls", () => {
  afterEach(() => {
    delete process.env.INGEST_SERVICE_TOKEN
  })

  it("believes a forwarded subject only alongside the service token", () => {
    process.env.INGEST_SERVICE_TOKEN = "secret"
    expect(forwardedSubject(request({ "x-service-token": "secret", "x-quota-subject": "user:prerun" }))).toBe("user:prerun")
    expect(forwardedSubject(request({ "x-service-token": "wrong", "x-quota-subject": "user:prerun" }))).toBeNull()
    expect(forwardedSubject(request({ "x-quota-subject": "user:prerun" }))).toBeNull()
  })

  it("matches a token stored with surrounding whitespace, which headers lose in transit", () => {
    process.env.INGEST_SERVICE_TOKEN = "secret\n"
    expect(forwardedSubject(request({ "x-service-token": "secret", "x-quota-subject": "user:prerun" }))).toBe("user:prerun")
    expect(internalCallHeaders("user:1")["x-service-token"]).toBe("secret")
  })

  it("trusts nothing when no token is configured", () => {
    expect(forwardedSubject(request({ "x-service-token": "", "x-quota-subject": "user:prerun" }))).toBeNull()
    expect(internalCallHeaders("user:1")).toEqual({})
  })
})
