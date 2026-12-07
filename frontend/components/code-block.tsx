"use client"

import { Check, Copy, Terminal } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { PrismLight as SyntaxHighlighter } from "react-syntax-highlighter"
import { dracula } from "react-syntax-highlighter/dist/esm/styles/prism"

import bash from "react-syntax-highlighter/dist/esm/languages/prism/bash"
import c from "react-syntax-highlighter/dist/esm/languages/prism/c"
import cpp from "react-syntax-highlighter/dist/esm/languages/prism/cpp"
import csharp from "react-syntax-highlighter/dist/esm/languages/prism/csharp"
import css from "react-syntax-highlighter/dist/esm/languages/prism/css"
import go from "react-syntax-highlighter/dist/esm/languages/prism/go"
import java from "react-syntax-highlighter/dist/esm/languages/prism/java"
import javascript from "react-syntax-highlighter/dist/esm/languages/prism/javascript"
import json from "react-syntax-highlighter/dist/esm/languages/prism/json"
import jsx from "react-syntax-highlighter/dist/esm/languages/prism/jsx"
import markdown from "react-syntax-highlighter/dist/esm/languages/prism/markdown"
import php from "react-syntax-highlighter/dist/esm/languages/prism/php"
import python from "react-syntax-highlighter/dist/esm/languages/prism/python"
import ruby from "react-syntax-highlighter/dist/esm/languages/prism/ruby"
import rust from "react-syntax-highlighter/dist/esm/languages/prism/rust"
import sql from "react-syntax-highlighter/dist/esm/languages/prism/sql"
import tsx from "react-syntax-highlighter/dist/esm/languages/prism/tsx"
import typescript from "react-syntax-highlighter/dist/esm/languages/prism/typescript"
import yaml from "react-syntax-highlighter/dist/esm/languages/prism/yaml"

/*
 * PrismLight with an explicit language set.
 *
 * The default `Prism` build registers ~200 grammars and sits in the workspace's
 * critical path via the assistant. Registering only what this product actually
 * shows keeps that cost proportional: the languages answers are written in,
 * plus every language the backend chunker parses, so any file retrieval can cite
 * is highlighted in the viewer. An unregistered language still renders — as
 * plain text rather than highlighted — so the failure mode is cosmetic.
 */
const LANGUAGES: Record<string, unknown> = {
  bash, sh: bash, shell: bash,
  c, cpp, csharp, cs: csharp,
  css,
  go,
  java,
  javascript, js: javascript,
  json,
  jsx,
  markdown, md: markdown,
  php,
  python, py: python,
  ruby, rb: ruby,
  rust, rs: rust,
  sql,
  tsx,
  typescript, ts: typescript,
  yaml, yml: yaml,
}

for (const [name, grammar] of Object.entries(LANGUAGES)) {
  SyntaxHighlighter.registerLanguage(name, grammar as never)
}

/** File extension → registered grammar, for the file viewer. */
const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx",
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  py: "python", go: "go", rs: "rust", java: "java", rb: "ruby", php: "php",
  c: "c", h: "c", cpp: "cpp", cc: "cpp", hpp: "cpp", cs: "csharp",
  json: "json", yml: "yaml", yaml: "yaml", css: "css", sql: "sql",
  sh: "bash", bash: "bash", md: "markdown",
}

export function languageForPath(path: string): string {
  const extension = path.split("/").pop()?.split(".").slice(1).pop()?.toLowerCase()
  return (extension && LANGUAGE_BY_EXTENSION[extension]) || "text"
}

/**
 * A `?lines=` value — `37` or `37-52` — as an inclusive range within a file of
 * `lineCount` lines, or null if it is absent, malformed or points past the end.
 */
export function parseLineRange(value: string | null | undefined, lineCount: number) {
  const match = value ? /^(\d+)(?:-(\d+))?$/.exec(value) : null
  if (!match) return null
  const start = Number(match[1])
  const end = Math.min(Number(match[2] ?? match[1]), lineCount)
  if (start < 1 || start > lineCount || end < start) return null
  return { start, end }
}

/** Above this size Prism's tokenising costs more than colour is worth. */
const HIGHLIGHT_MAX_CHARS = 200_000

interface SourceViewProps {
  path: string
  value: string
  /** Lines to mark and scroll to — a citation's range. */
  highlight?: { start: number; end: number } | null
}

/**
 * A whole source file, as the viewer shows it: highlighted, line-numbered, and
 * opened at the cited range when there is one (Appendix H, 6.3).
 *
 * Lines never wrap. A wrapped line occupies two rows while its number occupies
 * one, which silently desynchronises the gutter from the code — the numbers
 * would be wrong exactly where a citation points. Long lines scroll instead.
 * Numbers are unselectable, so copying the file copies only the code.
 */
export function SourceView({ path, value, highlight }: SourceViewProps) {
  const container = useRef<HTMLDivElement>(null)
  const language = value.length > HIGHLIGHT_MAX_CHARS ? "text" : languageForPath(path)
  const start = highlight?.start

  useEffect(() => {
    if (!start) return
    container.current
      ?.querySelector(`[data-line="${start}"]`)
      ?.scrollIntoView?.({ block: "center" })
  }, [start, value])

  return (
    <div ref={container} className="overflow-x-auto">
      <SyntaxHighlighter
        language={language}
        style={dracula}
        showLineNumbers
        wrapLines
        lineNumberStyle={{
          minWidth: `${String(value.split("\n").length).length + 1}ch`,
          paddingRight: "1rem",
          userSelect: "none",
          color: "hsl(var(--faint))",
        }}
        lineProps={(line: number) => {
          const marked = !!highlight && line >= highlight.start && line <= highlight.end
          return {
            "data-line": line,
            ...(marked ? { "data-highlighted": "" } : {}),
            style: {
              display: "block",
              background: marked ? "hsl(var(--primary) / 0.14)" : undefined,
              boxShadow: marked ? "inset 2px 0 0 hsl(var(--primary))" : undefined,
            },
          } as React.HTMLProps<HTMLElement>
        }}
        customStyle={{
          margin: 0,
          padding: "1rem 0",
          background: "transparent",
          fontSize: "0.875rem",
          lineHeight: "1.625",
          whiteSpace: "pre",
        }}
        codeTagProps={{ style: { whiteSpace: "pre" } }}
      >
        {value}
      </SyntaxHighlighter>
    </div>
  )
}

interface CodeBlockProps {
    language: string
    value: string
}

export function CodeBlock({ language, value }: CodeBlockProps) {
    const [isCopied, setIsCopied] = useState(false)

    const copyToClipboard = async () => {
        if (!value) return
        await navigator.clipboard.writeText(value)
        setIsCopied(true)
        setTimeout(() => setIsCopied(false), 2000)
    }

    return (
        <div className="relative w-full max-w-full grid rounded-lg overflow-hidden border border-border shadow-sm bg-card my-4">
            <div className="flex items-center justify-between px-4 py-2 bg-surface-raised border-b border-border">
                <div className="flex items-center gap-2 text-muted-foreground">
                    <Terminal className="h-4 w-4" />
                    <span className="text-xs font-mono uppercase">{language || "CODE"}</span>
                </div>
                <button
                    onClick={copyToClipboard}
                    className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
                >
                    {isCopied ? (
                        <>
                            <Check className="h-3.5 w-3.5 text-primary" />
                            <span className="text-primary">Copied!</span>
                        </>
                    ) : (
                        <>
                            <Copy className="h-3.5 w-3.5" />
                            <span>Copy</span>
                        </>
                    )}
                </button>
            </div>
            <div className="relative overflow-x-scroll [&::-webkit-scrollbar]:h-2.5 [&::-webkit-scrollbar-track]:bg-muted [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-border">
                <SyntaxHighlighter
                    language={language}
                    style={dracula}
                    customStyle={{
                        margin: 0,
                        padding: "1.5rem",
                        paddingRight: "2.5rem",
                        background: "transparent",
                        fontSize: "0.9rem",
                        lineHeight: "1.5",
                        whiteSpace: "pre",
                        wordBreak: "normal",
                    }}
                    wrapLines={false}
                    wrapLongLines={false}
                >
                    {value}
                </SyntaxHighlighter>
            </div>
            {/* Scroll Hint Overlay - Shadow falling from right to inside */}
            <div className="absolute right-0 top-10 bottom-2.5 w-8 bg-gradient-to-l from-card/80 to-transparent pointer-events-none from-card/80" />
        </div>
    )
}
