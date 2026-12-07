// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { render, screen } from "@testing-library/react"
import { Markdown } from "./markdown"

/*
 * mermaid is loaded on demand and draws with real browser layout APIs jsdom does
 * not have, so the module is replaced: these tests pin the wiring — a valid
 * diagram is drawn, an invalid one stays readable as code — not mermaid itself.
 */
const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn(),
  render: vi.fn(),
}))
vi.mock("mermaid", () => ({ default: mermaid }))

const push = vi.hoisted(() => vi.fn())
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }))

const links = { username: "owner", repo: "name" }

describe("Markdown — file citations", () => {
  it("turns a cited path into a link to the viewer", () => {
    render(<Markdown fileLinks={links}>{"See `lib/session.ts` for details."}</Markdown>)

    const link = screen.getByRole("link", { name: "lib/session.ts" })
    expect(link).toHaveAttribute("href", "/owner/name?file=lib%2Fsession.ts")
  })

  it("links a nested path", () => {
    render(<Markdown fileLinks={links}>{"In `app/api/gemini/route.ts`."}</Markdown>)

    expect(screen.getByRole("link", { name: "app/api/gemini/route.ts" })).toBeInTheDocument()
  })

  it("links a bare filename", () => {
    render(<Markdown fileLinks={links}>{"Check `package.json`."}</Markdown>)

    expect(screen.getByRole("link", { name: "package.json" })).toBeInTheDocument()
  })

  it("carries a cited line range to the viewer", () => {
    render(<Markdown fileLinks={links}>{"See `lib/index.js:37-52` and `lib/a.ts:L9`."}</Markdown>)

    expect(screen.getByRole("link", { name: "lib/index.js:37-52" }))
      .toHaveAttribute("href", "/owner/name?file=lib%2Findex.js&lines=37-52")
    expect(screen.getByRole("link", { name: "lib/a.ts:L9" }))
      .toHaveAttribute("href", "/owner/name?file=lib%2Fa.ts&lines=9")
  })

  it("navigates client-side, so the conversation survives the click", () => {
    // A plain <a href> reloads the page and drops the assistant's state. A
    // client-side link is cancelled by the router instead of followed.
    render(<Markdown fileLinks={links}>{"See `lib/session.ts`."}</Markdown>)

    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })
    screen.getByRole("link", { name: "lib/session.ts" }).dispatchEvent(click)

    expect(click.defaultPrevented).toBe(true)
    expect(push).toHaveBeenCalledWith("/owner/name?file=lib%2Fsession.ts", { scroll: false })
  })

  it("leaves a modified click to the browser, so open-in-new-tab works", () => {
    push.mockClear()
    render(<Markdown fileLinks={links}>{"See `lib/session.ts`."}</Markdown>)

    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ctrlKey: true })
    screen.getByRole("link", { name: "lib/session.ts" }).dispatchEvent(click)

    expect(click.defaultPrevented).toBe(false)
    expect(push).not.toHaveBeenCalled()
  })

  it("does not nest a citation inside a link the model already wrote", () => {
    // `[`lib/index.js`](https://github.com/...)` — an <a> inside an <a> is
    // invalid HTML and a hydration error; the outer link wins.
    render(<Markdown fileLinks={links}>{"See [`lib/index.js`](https://github.com/o/r/blob/main/lib/index.js)."}</Markdown>)

    const anchors = document.querySelectorAll("a")
    expect(anchors).toHaveLength(1)
    expect(anchors[0]).toHaveAttribute("href", "https://github.com/o/r/blob/main/lib/index.js")
    expect(anchors[0].querySelector("code")).toHaveTextContent("lib/index.js")
  })

  it("does not link code that merely looks like an identifier", () => {
    // A false positive turns prose into a dead link, which is worse than no link.
    render(<Markdown fileLinks={links}>{"Call `useState()` to begin."}</Markdown>)

    expect(screen.queryByRole("link")).not.toBeInTheDocument()
    expect(screen.getByText("useState()")).toBeInTheDocument()
  })

  it("does not link a shell command", () => {
    render(<Markdown fileLinks={links}>{"Run `npm run dev` first."}</Markdown>)
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
  })

  it("does not link an absolute filesystem path", () => {
    render(<Markdown fileLinks={links}>{"Never read `/etc/passwd`."}</Markdown>)
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
  })

  it("does not link a bare domain", () => {
    render(<Markdown fileLinks={links}>{"Hosted at `codeatlas.dev` today."}</Markdown>)
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
  })

  it("leaves paths unlinked when no repository context is given", () => {
    // The file viewer renders READMEs; a path there must not link to itself.
    render(<Markdown>{"See `lib/session.ts`."}</Markdown>)

    expect(screen.queryByRole("link")).not.toBeInTheDocument()
    expect(screen.getByText("lib/session.ts")).toBeInTheDocument()
  })
})

describe("Markdown — rendering", () => {
  it("renders headings and paragraphs", () => {
    render(<Markdown>{"# Title\n\nSome body text."}</Markdown>)

    expect(screen.getByRole("heading", { name: "Title" })).toBeInTheDocument()
    expect(screen.getByText("Some body text.")).toBeInTheDocument()
  })

  it("renders GFM tables", () => {
    render(<Markdown>{"| A | B |\n| --- | --- |\n| 1 | 2 |"}</Markdown>)

    expect(screen.getByRole("table")).toBeInTheDocument()
    expect(screen.getByRole("columnheader", { name: "A" })).toBeInTheDocument()
  })

  it("opens external links safely in a new tab", () => {
    render(<Markdown>{"[docs](https://example.com)"}</Markdown>)

    const link = screen.getByRole("link", { name: "docs" })
    expect(link).toHaveAttribute("target", "_blank")
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"))
  })

  it("does not execute raw HTML by default", () => {
    // Model output is untrusted; rehypeRaw stays off unless explicitly allowed.
    render(<Markdown>{'<img src="x" onerror="alert(1)" />'}</Markdown>)

    expect(document.querySelector("img")).toBeNull()
  })

  it("renders raw HTML when explicitly allowed", () => {
    render(<Markdown allowHtml>{"<strong>bold</strong>"}</Markdown>)

    expect(screen.getByText("bold").tagName).toBe("STRONG")
  })
})

describe("Markdown — mermaid diagrams", () => {
  const diagram = "```mermaid\ngraph TD\n  A[Request] --> B{Allowed?}\n```"

  afterEach(() => {
    vi.clearAllMocks()
  })

  it("draws a valid mermaid block as a diagram", async () => {
    mermaid.parse.mockResolvedValue({ diagramType: "flowchart-v2" })
    mermaid.render.mockResolvedValue({ svg: '<svg data-testid="mermaid-svg"></svg>' })

    render(<Markdown>{diagram}</Markdown>)

    expect(await screen.findByTestId("mermaid-svg")).toBeInTheDocument()
    expect(mermaid.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ startOnLoad: false, securityLevel: "strict" })
    )
    // The source stays one click away, for copying or checking the diagram.
    expect(screen.getByText("Diagram source")).toBeInTheDocument()
  })

  it("draws a diagram the model wrote invalidly, by quoting its labels", async () => {
    // As written, `(Boolean, RegExp)` inside [...] is a syntax error.
    mermaid.parse.mockImplementation(async (source: string) => source.includes('["'))
    mermaid.render.mockResolvedValue({ svg: '<svg data-testid="mermaid-svg"></svg>' })

    render(<Markdown>{["```mermaid", "graph TD", "  A[check origin (Boolean, RegExp)] --> B", "```"].join("\n")}</Markdown>)

    expect(await screen.findByTestId("mermaid-svg")).toBeInTheDocument()
    expect(mermaid.render).toHaveBeenCalledWith(
      expect.any(String),
      ["graph TD", '  A["check origin (Boolean, RegExp)"] --> B'].join("\n")
    )
  })

  it("keeps an undrawable mermaid block readable as code, and says so", async () => {
    mermaid.parse.mockResolvedValue(false)

    render(<Markdown>{diagram}</Markdown>)

    expect(await screen.findByText(/couldn.t be drawn/)).toBeInTheDocument()
    expect(mermaid.render).not.toHaveBeenCalled()
    expect(screen.queryByTestId("mermaid-svg")).toBeNull()
    // The code block splits source across highlighted spans, so read it whole.
    expect(document.body.textContent).toContain("A[Request] --> B{Allowed?}")
  })
})
