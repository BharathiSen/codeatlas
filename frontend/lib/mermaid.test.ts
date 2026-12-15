import { describe, expect, it } from "vitest"
import { MERMAID_LABEL_RULE, mermaidFromFence, repairMermaid } from "./mermaid"

describe("repairMermaid", () => {
  it("quotes a square label that holds parentheses — the observed failure", () => {
    // From the 2026-12-07 walkthrough: invalid as written, so it rendered as code.
    const source = "graph TD\n    A --> DynamicCheck[Test requestOrigin against<br>options.origin (Boolean, RegExp, Array, or Function)]"

    expect(repairMermaid(source)).toBe(
      'graph TD\n    A --> DynamicCheck["Test requestOrigin against<br>options.origin (Boolean, RegExp, Array, or Function)"]'
    )
  })

  it("quotes every shape: square, diamond, round, stadium, subroutine, circle, hexagon", () => {
    const source = [
      "flowchart LR",
      "  a[x: y] --> b{is it?}",
      "  c(f(x)) --> d([start: here])",
      "  e[[sub]] --> f((dot)) --> g{{hex}}",
    ].join("\n")

    expect(repairMermaid(source)).toBe([
      "flowchart LR",
      '  a["x: y"] --> b{"is it?"}',
      '  c("f(x)") --> d(["start: here"])',
      '  e[["sub"]] --> f(("dot")) --> g{{"hex"}}',
    ].join("\n"))
  })

  it("leaves labels that are already quoted untouched", () => {
    const source = 'graph TD\n  A["Already (fine)"] --> B{"Quoted?"}'
    expect(repairMermaid(source)).toBe(source)
  })

  it("escapes a double quote inside a label rather than ending it early", () => {
    expect(repairMermaid('graph TD\n  A[say "hi"]')).toBe('graph TD\n  A["say #quot;hi#quot;"]')
  })

  it("does not touch edge labels, directives or comments", () => {
    const source = [
      "graph TD",
      "  %% a comment (with parens)",
      "  A -->|calls f(x)| B",
      "  A -- Yes --> C",
      "  classDef hot fill:#f00",
      "  style A fill:#333",
    ].join("\n")

    expect(repairMermaid(source)).toBe(source)
  })

  it("only rewrites flowcharts — other diagram types have their own grammar", () => {
    const source = "sequenceDiagram\n  Client->>Server: GET /items (paged)"
    expect(repairMermaid(source)).toBe(source)
  })

  it("leaves an unterminated label alone rather than guessing", () => {
    // Mid-stream source: the closing bracket has not arrived yet.
    const source = "graph TD\n  A[still being writ"
    expect(repairMermaid(source)).toBe(source)
  })
})

describe("MERMAID_LABEL_RULE", () => {
  it("tells the model to quote labels, with an example", () => {
    expect(MERMAID_LABEL_RULE).toMatch(/double quotes/i)
    expect(MERMAID_LABEL_RULE).toContain('A["')
  })
})

describe("mermaidFromFence", () => {
  it("reads a mermaid fence as written", () => {
    expect(mermaidFromFence("mermaid", "flowchart LR\n  A --> B")).toBe("flowchart LR\n  A --> B")
  })

  it("restores the header of a fence named after its diagram type — the observed failure", () => {
    expect(mermaidFromFence("flowchart", '    A["App"] --> B["lib/index.js"]')).toBe(
      'flowchart TD\n    A["App"] --> B["lib/index.js"]'
    )
    expect(mermaidFromFence("sequenceDiagram", "  A->>B: hi")).toBe("sequenceDiagram\n  A->>B: hi")
  })

  it("keeps a header that is already there", () => {
    expect(mermaidFromFence("graph", "graph LR\n  A --> B")).toBe("graph LR\n  A --> B")
  })

  it("leaves ordinary code blocks alone", () => {
    expect(mermaidFromFence("js", "const graph = 1")).toBeNull()
    expect(mermaidFromFence(undefined, "A --> B")).toBeNull()
  })
})
