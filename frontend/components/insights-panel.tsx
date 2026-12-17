"use client"

import { useCallback, useEffect, useState } from "react"
import { AlertTriangle, Loader2, RefreshCw, Sparkles } from "lucide-react"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Progress } from "@/components/ui/progress"
import { Markdown } from "@/components/markdown"
import { cn } from "@/lib/utils"
import { INSIGHT_ORDER, INSIGHTS, type InsightKind } from "@/lib/insights"
import { describeRefusal, signInWouldHelp } from "@/lib/quota-message"
import { SignInLink } from "@/components/site/account-menu"

interface InsightsPanelProps {
  username: string
  repo: string
}

interface InsightState {
  markdown?: string
  error?: string
  /**
   * What the visitor can do about the error. Retrying a daily-limit refusal
   * fails again until the reset, so that case offers sign-in (anonymous) or
   * nothing (signed in) instead of "Try again".
   */
  remedy?: "retry" | "sign-in" | "none"
  /** True while generating, or — without `startedAt` — while looking for a saved analysis. */
  loading: boolean
  /** When the running request began. Kept here so switching tabs does not restart the percentage. */
  startedAt?: number
  cached?: boolean
  /** True when the repository did not fit the token budget and was cut. */
  truncated?: boolean
}

/** Elapsed time at which the estimate has covered about two thirds of its range. */
const PROGRESS_TIME_CONSTANT_MS = 12_000

/**
 * How far along a running analysis probably is.
 *
 * The analysis arrives in one response, so there is no real progress to read.
 * This is an estimate from elapsed time: quick at first, slowing as it goes,
 * and never past 95% — only the result itself finishes it.
 */
function AnalysisProgress({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [])

  const elapsed = Math.max(0, now - startedAt)
  const percent = Math.floor(95 * (1 - Math.exp(-elapsed / PROGRESS_TIME_CONSTANT_MS)))

  return (
    <div className="flex w-full max-w-56 flex-col items-center gap-2">
      <span className="font-mono text-2xl tabular-nums text-foreground">{percent}%</span>
      <Progress value={percent} aria-label="Analysis progress" className="h-1.5" />
    </div>
  )
}

/**
 * Repository intelligence surface: runs one whole-repository analysis at a time
 * and renders the resulting document.
 *
 * Results are cached server-side, so revisiting a tab is free. Opening a tab
 * only looks for a saved analysis (free, and the example repositories have all
 * six pre-run); generating one is requested explicitly — it consumes the daily
 * quota, and silently spending it on analyses nobody asked for would be hostile.
 */
export default function InsightsPanel({ username, repo }: InsightsPanelProps) {
  const [active, setActive] = useState<InsightKind>(INSIGHT_ORDER[0])
  const [results, setResults] = useState<Record<string, InsightState>>({})

  const current = results[active] ?? { loading: false }

  const run = useCallback(
    async (kind: InsightKind, forceRefresh = false) => {
      setResults((prev) => ({ ...prev, [kind]: { loading: true, startedAt: Date.now() } }))

      try {
        const response = await fetch("/api/insights", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ username, repo, kind, force_refresh: forceRefresh }),
        })
        const payload = await response.json()

        if (!response.ok || !payload.success) {
          setResults((prev) => ({
            ...prev,
            [kind]: {
              loading: false,
              error: describeRefusal(payload),
              remedy:
                payload.code === "rate_limited" ? (signInWouldHelp(payload) ? "sign-in" : "none") : "retry",
            },
          }))
          return
        }

        setResults((prev) => ({
          ...prev,
          [kind]: {
            loading: false,
            markdown: payload.data.markdown,
            cached: payload.cached,
            truncated: payload.usage?.truncated ?? false,
          },
        }))
      } catch {
        setResults((prev) => ({
          ...prev,
          [kind]: {
            loading: false,
            // A network failure; the server never answered.
            error: "Couldn't reach CodeAtlas. Check your connection and try again.",
            remedy: "retry",
          },
        }))
      }
    },
    [username, repo]
  )

  // Show a saved analysis on opening its tab, without spending anything.
  useEffect(() => {
    if (results[active]) return
    const kind = active
    setResults((prev) => ({ ...prev, [kind]: { loading: true } }))

    const settle = (found: Partial<InsightState>) =>
      setResults((prev) =>
        // Only the lookup's own placeholder is replaced, never a run started meanwhile.
        prev[kind]?.loading && !prev[kind]?.startedAt ? { ...prev, [kind]: { loading: false, ...found } } : prev
      )

    fetch("/api/insights", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, repo, kind, cache_only: true }),
    })
      .then((response) => response.json())
      .then((payload) =>
        settle(
          payload.success && payload.data?.markdown
            ? { markdown: payload.data.markdown, cached: true, truncated: payload.usage?.truncated ?? false }
            : {}
        )
      )
      // No saved analysis to show; the visitor can still run one.
      .catch(() => settle({}))
  }, [active, results, username, repo])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        role="tablist"
        aria-label="Repository analyses"
        className="flex flex-wrap gap-1.5 border-b border-border px-4 py-2.5"
      >
        {INSIGHT_ORDER.map((kind) => {
          const selected = kind === active
          return (
            <button
              key={kind}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setActive(kind)}
              className={cn(
                "rounded-md px-2.5 py-1.5 font-mono text-[11px] uppercase tracking-[0.08em] transition-colors",
                selected
                  ? "bg-primary/[0.12] text-primary"
                  : "text-muted-foreground hover:text-foreground"
              )}
            >
              {INSIGHTS[kind].label}
            </button>
          )
        })}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="p-6">
          {current.loading && current.startedAt && (
            <div className="flex flex-col items-center gap-4 py-16">
              <Loader2 className="h-5 w-5 animate-spin text-primary" />
              <p
                role="status"
                aria-live="polite"
                className="font-mono text-xs uppercase tracking-[0.16em] text-muted-foreground"
              >
                Analysing repository…
              </p>
              <AnalysisProgress key={active} startedAt={current.startedAt} />
            </div>
          )}

          {!current.loading && current.error && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/[0.06] p-4">
              <p className="m-0 text-sm text-foreground">{current.error}</p>
              {current.remedy === "retry" && (
                <button
                  type="button"
                  onClick={() => run(active)}
                  className="mt-3 rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
                >
                  Try again
                </button>
              )}
              {current.remedy === "sign-in" && (
                <div className="mt-3 inline-flex">
                  <SignInLink />
                </div>
              )}
            </div>
          )}

          {!current.loading && !current.error && !current.markdown && (
            <div className="mx-auto max-w-md py-16 text-center">
              <Sparkles className="mx-auto h-6 w-6 text-primary" aria-hidden="true" />
              <h3 className="mt-4 font-head text-lg font-bold text-foreground">
                {INSIGHTS[active].label}
              </h3>
              <p className="mx-auto mt-2 text-sm leading-relaxed text-muted-foreground">
                {INSIGHTS[active].blurb}
              </p>
              <button
                type="button"
                onClick={() => run(active)}
                className="ca-btn-gradient mt-6 rounded-lg px-4 py-2.5 text-[13px] font-semibold"
              >
                Run analysis
              </button>
            </div>
          )}

          {!current.loading && current.markdown && (
            <>
              {current.truncated && (
                <div
                  role="note"
                  className="mb-4 flex gap-3 rounded-lg border border-yellow-500/40 bg-yellow-500/[0.07] p-3.5"
                >
                  <AlertTriangle
                    className="mt-0.5 h-4 w-4 flex-none text-yellow-500"
                    aria-hidden="true"
                  />
                  <p className="m-0 text-[13px] leading-relaxed text-muted-foreground">
                    <span className="font-medium text-foreground">Partial analysis.</span>{" "}
                    This repository exceeded the context budget, so only part of it was read.
                    Sections may omit files entirely — treat anything absent here as unverified
                    rather than missing from the codebase.
                  </p>
                </div>
              )}

              <div className="mb-4 flex items-center justify-between gap-3">
                <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-faint">
                  {current.cached ? "cached result" : "freshly generated"}
                </span>
                <button
                  type="button"
                  onClick={() => run(active, true)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground transition-colors hover:border-primary/45 hover:text-foreground"
                >
                  <RefreshCw className="h-3 w-3" aria-hidden="true" />
                  Regenerate
                </button>
              </div>

              <Markdown fileLinks={{ username, repo }}>{current.markdown}</Markdown>
            </>
          )}
        </div>
      </ScrollArea>
    </div>
  )
}
