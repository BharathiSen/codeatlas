"use client"

import { createContext, useContext, useEffect, useId, useMemo, useState } from "react"
import type { Components } from "react-markdown"
import { useRouter } from "next/navigation"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import rehypeRaw from "rehype-raw"
import { CodeBlock } from "@/components/code-block"
import { mermaidFromFence, repairMermaid } from "@/lib/mermaid"
import { cn } from "@/lib/utils"

interface MarkdownProps {
  children: string
  /** Allow raw HTML. Only for trusted repository files, never model output. */
  allowHtml?: boolean
  /**
   * When set, inline code that looks like a repository path becomes a link that
   * opens the file in the viewer. Product goal P2.
   */
  fileLinks?: { username: string; repo: string }
  className?: string
}

/**
 * Is this inline-code span a citation into the repository — a path, optionally
 * with a line or line range (`lib/index.js:37`, `lib/index.js:37-52`, `:L37`)?
 * Returns the path and range, or null.
 *
 * Deliberately conservative. A false positive turns prose into a dead link, so
 * the test requires a real extension and rejects anything with a URL scheme,
 * whitespace, or shell/expression punctuation. `lib/queries.ts` passes;
 * `useState()`, `npm run dev` and `https://x.dev/a.js` do not.
 */
const CITATION = /^([A-Za-z0-9._\-/]+\.[A-Za-z0-9]{1,10})(?::L?(\d+)(?:-L?(\d+))?)?$/

function parseCitation(text: string): { path: string; lines?: string } | null {
  const match = CITATION.exec(text)
  if (!match) return null
  const [, path, start, end] = match
  if (path.startsWith("/") || path.startsWith(".")) return null
  // A bare filename is linkable; anything deeper must not look like a domain.
  if (/^[A-Za-z0-9-]+\.(com|dev|io|org|net|app)$/i.test(path)) return null
  return { path, lines: start ? (end ? `${start}-${end}` : start) : undefined }
}

/** True inside a link the markdown itself wrote, where a citation must not nest. */
const InsideLink = createContext(false)

/**
 * A citation that opens in the viewer without leaving the page.
 *
 * A plain `<a href>` is a full page load, which discards the conversation that
 * produced the citation (Appendix H, 6.1). A plain click goes through the router
 * instead — the same `router.push` the explorer uses — so only the `?file=` query
 * changes and every pane keeps its state. Modified and middle clicks are left to
 * the browser, so "open in new tab" still works. Inside a link the model wrote
 * (`[\`lib/a.ts\`](https://…)`) it renders as plain code: an anchor inside an
 * anchor is invalid HTML, and the outer link already says where to go.
 */
export function CitationLink({ href, title, className, children }: {
  href: string
  title: string
  /** The inline-code look; link decoration is added here. */
  className: string
  children: React.ReactNode
}) {
  const router = useRouter()
  if (useContext(InsideLink)) return <code className={className}>{children}</code>
  return (
    <a
      href={href}
      title={title}
      className={cn(className, "underline decoration-primary/40 underline-offset-2 hover:decoration-primary")}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
        event.preventDefault()
        router.push(href, { scroll: false })
      }}
    >
      {children}
    </a>
  )
}

/** Wait for the stream to pause before parsing — a half-written diagram is not one. */
const MERMAID_SETTLE_MS = 250

/**
 * A ```mermaid fence, drawn as a diagram.
 *
 * Answers to architecture questions arrive as Mermaid source; rendering it as
 * code meant "diagram generation" showed none (Appendix H, 1.4). mermaid is
 * imported on first use, so it costs nothing on a page without a diagram.
 * Model output is untrusted: `securityLevel: "strict"` disables click handlers
 * and HTML labels and sanitises the SVG.
 *
 * Model output is often invalid as written — unquoted `(`, `:` or `'` inside a
 * node label — so the source is tried as written and then with its labels
 * quoted (`repairMermaid`, 6.2). If neither parses, the code block stays and
 * says so: a diagram can fail, but never silently and never by disappearing.
 */
function MermaidBlock({ source }: { source: string }) {
  const id = `mermaid-${useId().replace(/[^a-zA-Z0-9]/g, "")}`
  const [drawn, setDrawn] = useState<{ source: string; svg: string } | null>(null)
  const [failed, setFailed] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        const { default: mermaid } = await import("mermaid")
        mermaid.initialize({ startOnLoad: false, theme: "dark", securityLevel: "strict" })
        for (const candidate of [source, repairMermaid(source)]) {
          if (!(await mermaid.parse(candidate, { suppressErrors: true }))) continue
          const { svg } = await mermaid.render(id, candidate)
          if (!cancelled) setDrawn({ source, svg })
          return
        }
        if (!cancelled) setFailed(source)
      } catch {
        if (!cancelled) setFailed(source)
      }
    }, MERMAID_SETTLE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [id, source])

  if (drawn?.source !== source) {
    return (
      <>
        <CodeBlock language="mermaid" value={source} />
        {failed === source && (
          <p className="-mt-2 mb-3 text-xs text-muted-foreground">
            This diagram couldn&apos;t be drawn, so its source is shown instead.
          </p>
        )}
      </>
    )
  }

  return (
    <figure className="my-4">
      <div
        className="overflow-x-auto rounded-lg border border-border bg-background p-4 [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
        dangerouslySetInnerHTML={{ __html: drawn.svg }}
      />
      <details className="mt-2">
        <summary className="cursor-pointer text-xs text-muted-foreground">Diagram source</summary>
        <CodeBlock language="mermaid" value={source} />
      </details>
    </figure>
  )
}

/**
 * The single markdown renderer.
 *
 * The assistant, the insights panel and the file viewer previously each carried
 * their own `ReactMarkdown` component map, which drifted apart — different link
 * colours, different table borders, one with code highlighting and one without.
 * One renderer means a rendering fix lands everywhere at once.
 *
 * `allowHtml` is opt-in because `rehypeRaw` renders embedded HTML verbatim. That
 * is reasonable for a README the user chose to open and unreasonable for model
 * output, so the assistant leaves it off.
 */
export function Markdown({ children, allowHtml = false, fileLinks, className }: MarkdownProps) {
  const username = fileLinks?.username
  const repo = fileLinks?.repo
  /*
   * Memoised: ReactMarkdown uses these functions as component types, so a fresh
   * map on every render unmounts and remounts the whole answer. While an answer
   * streams that meant every diagram dropped back to its source for the settle
   * delay on each chunk — the chat visibly flickered.
   */
  const components = useMemo(() => markdownComponents(
    username && repo ? { username, repo } : undefined
  ), [username, repo])

  return (
    <div className={cn("prose prose-invert max-w-none break-words", className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={allowHtml ? [rehypeRaw] : []}
        components={components}
      >
        {children}
      </ReactMarkdown>
    </div>
  )
}

function markdownComponents(fileLinks: MarkdownProps["fileLinks"]): Components {
  return {
    code({ className: codeClass, children: codeChildren, ...props }: any) {
      const match = /language-(\w+)/.exec(codeClass || "")

      const diagram = props.inline ? null : mermaidFromFence(match?.[1], String(codeChildren).replace(/\n$/, ""))
      if (diagram) return <MermaidBlock source={diagram} />

      if (!props.inline && match) {
        return (
          <CodeBlock
            language={match[1]}
            value={String(codeChildren).replace(/\n$/, "")}
          />
        )
      }

      const text = String(codeChildren)
      const codeClasses =
        "rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[0.85em] text-primary"

      // Turn a cited path into a link to the file viewer.
      const citation = fileLinks ? parseCitation(text) : null
      if (fileLinks && citation) {
        const query = `file=${encodeURIComponent(citation.path)}${
          citation.lines ? `&lines=${citation.lines}` : ""
        }`
        return (
          <CitationLink
            href={`/${fileLinks.username}/${fileLinks.repo}?${query}`}
            title={`Open ${text}`}
            className={codeClasses}
          >
            {codeChildren}
          </CitationLink>
        )
      }

      return (
        <code className={codeClasses} {...props}>
          {codeChildren}
        </code>
      )
    },

    a({ href, children }) {
      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="font-medium text-primary underline-offset-2 hover:underline"
        >
          <InsideLink.Provider value={true}>{children}</InsideLink.Provider>
        </a>
      )
    },

    p({ children }) {
      return <p className="mb-3 leading-relaxed last:mb-0">{children}</p>
    },

    ul({ children }) {
      return <ul className="my-3 list-disc space-y-1 pl-5">{children}</ul>
    },

    ol({ children }) {
      return <ol className="my-3 list-decimal space-y-1 pl-5">{children}</ol>
    },

    li({ children }) {
      return <li className="pl-1 leading-relaxed">{children}</li>
    },

    h1({ children }) {
      return <h1 className="mb-3 mt-6 font-head text-2xl font-bold first:mt-0">{children}</h1>
    },
    h2({ children }) {
      return <h2 className="mb-2.5 mt-6 font-head text-xl font-bold first:mt-0">{children}</h2>
    },
    h3({ children }) {
      return <h3 className="mb-2 mt-5 font-head text-base font-semibold first:mt-0">{children}</h3>
    },

    // Tables scroll inside their own container so a wide table never
    // forces the surrounding pane to scroll horizontally.
    table({ children }) {
      return (
        <div className="my-4 overflow-x-auto rounded-lg border border-border">
          <table className="w-full text-left text-sm">{children}</table>
        </div>
      )
    },
    th({ children }) {
      return (
        <th className="border-b border-border bg-muted px-4 py-2 font-medium text-foreground">
          {children}
        </th>
      )
    },
    td({ children }) {
      return <td className="border-b border-border px-4 py-2 align-top last:border-0">{children}</td>
    },

    blockquote({ children }) {
      return (
        <blockquote className="my-3 border-l-2 border-primary/60 pl-4 italic text-muted-foreground">
          {children}
        </blockquote>
      )
    },

    hr() {
      return <hr className="my-6 border-border" />
    },

    img({ src, alt }) {
      // eslint-disable-next-line @next/next/no-img-element
      return <img src={src as string} alt={alt ?? ""} className="my-4 h-auto max-w-full rounded-lg" />
    },
  }
}
