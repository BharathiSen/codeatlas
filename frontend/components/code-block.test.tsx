// @vitest-environment jsdom
import { describe, expect, it } from "vitest"
import { render } from "@testing-library/react"
import { languageForPath, parseLineRange, SourceView } from "./code-block"

describe("languageForPath", () => {
  it("maps source extensions to registered grammars", () => {
    expect(languageForPath("lib/index.js")).toBe("javascript")
    expect(languageForPath("src/a.mjs")).toBe("javascript")
    expect(languageForPath("app/page.tsx")).toBe("tsx")
    expect(languageForPath("pkg/main.go")).toBe("go")
    expect(languageForPath("click/core.py")).toBe("python")
  })

  it("falls back to plain text for anything unregistered", () => {
    expect(languageForPath("LICENSE")).toBe("text")
    expect(languageForPath("src/main.zig")).toBe("text")
  })
})

describe("parseLineRange", () => {
  it("reads a line or a range, clamped to the file", () => {
    expect(parseLineRange("37", 100)).toEqual({ start: 37, end: 37 })
    expect(parseLineRange("37-52", 100)).toEqual({ start: 37, end: 52 })
    expect(parseLineRange("90-140", 100)).toEqual({ start: 90, end: 100 })
  })

  it("ignores ranges that are absent, malformed or outside the file", () => {
    expect(parseLineRange(null, 100)).toBeNull()
    expect(parseLineRange("abc", 100)).toBeNull()
    expect(parseLineRange("200", 100)).toBeNull()
    expect(parseLineRange("52-37", 100)).toBeNull()
  })
})

describe("SourceView", () => {
  const value = ["function a() {", "  return 1", "}", "const b = 2"].join("\n")

  it("highlights the syntax of a known language", () => {
    const tokens = (path: string) => {
      const { container, unmount } = render(<SourceView path={path} value={value} />)
      const keyword = [...container.querySelectorAll(".token")].find((el) => el.textContent === "function")
      unmount()
      return keyword
    }
    // Prism splits a known language into styled tokens; plain text has none.
    expect(tokens("lib/a.js")).toBeDefined()
    expect(tokens("LICENSE")).toBeUndefined()
  })

  it("numbers every line and marks the cited range", () => {
    const { container } = render(<SourceView path="lib/a.js" value={value} highlight={{ start: 2, end: 3 }} />)

    const lines = container.querySelectorAll("[data-line]")
    expect(lines).toHaveLength(4)
    const marked = [...container.querySelectorAll("[data-highlighted]")].map((el) => el.getAttribute("data-line"))
    expect(marked).toEqual(["2", "3"])
  })
})
