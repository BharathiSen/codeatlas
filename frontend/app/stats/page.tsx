import type { Metadata } from "next"
import { SiteShell } from "@/components/site/site-shell"
import { FALLBACK_REASONS, readDailyStats, type DayStats } from "@/lib/metrics"

export const metadata: Metadata = {
  title: "Stats - CodeAtlas",
  description: "Live answer metrics: how often answers are grounded by retrieval, cache hits and latency.",
}

// Read on every request: these are live counters, not a build-time snapshot.
export const dynamic = "force-dynamic"

const FALLBACK_LABELS: Record<(typeof FALLBACK_REASONS)[number], string> = {
  no_matches: "not indexed yet",
  unavailable: "retrieval offline",
  file_scoped: "single open file",
  not_attempted: "no repository context",
}

function share(part: number, whole: number): string {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : "—"
}

function seconds(ms: number | null): string {
  return ms === null ? "—" : `${(ms / 1000).toFixed(1)} s`
}

function Tile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="bg-background p-5">
      <div className="mb-1.5 font-mono text-[11px] uppercase tracking-[0.08em] text-muted-foreground">{label}</div>
      <div className="font-head text-[28px] font-semibold tracking-[-0.02em] text-foreground">{value}</div>
      {note && <div className="mt-1 text-xs text-muted-foreground">{note}</div>}
    </div>
  )
}

function Week({ days }: { days: DayStats[] }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-border">
      <table className="w-full text-left text-[13px]">
        <thead>
          <tr className="text-muted-foreground">
            <th className="px-4 py-2 font-medium">Day (UTC)</th>
            <th className="px-4 py-2 text-right font-medium">Answers</th>
            <th className="px-4 py-2 text-right font-medium">Grounded</th>
            <th className="px-4 py-2 text-right font-medium">Cached</th>
            <th className="px-4 py-2 text-right font-medium">p50</th>
            <th className="px-4 py-2 text-right font-medium">p95</th>
          </tr>
        </thead>
        <tbody className="font-mono">
          {days.map((day) => (
            <tr key={day.day} className="border-t border-border text-muted-foreground">
              <td className="px-4 py-2 text-foreground">{day.day}</td>
              <td className="px-4 py-2 text-right">{day.answers}</td>
              <td className="px-4 py-2 text-right">{share(day.retrievalUsed, day.answers)}</td>
              <td className="px-4 py-2 text-right">{share(day.cached, day.answers)}</td>
              <td className="px-4 py-2 text-right">{seconds(day.p50Ms)}</td>
              <td className="px-4 py-2 text-right">{seconds(day.p95Ms)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/**
 * Live answer metrics (Appendix H, 3.1). Public on purpose: the counters reveal
 * nothing about any visitor or repository — only how the system is behaving,
 * which is the claim this page exists to back.
 */
export default async function StatsPage() {
  const days = await readDailyStats(7)
  const today = days?.[0]
  const fallbacks = today
    ? FALLBACK_REASONS.filter((reason) => today.fallbacks[reason] > 0)
        .map((reason) => `${today.fallbacks[reason]} ${FALLBACK_LABELS[reason]}`)
        .join(" · ")
    : ""

  return (
    <SiteShell>
      <section className="mx-auto max-w-[760px] px-6 pb-10 pt-20 text-center lg:pt-24">
        <div className="mb-3.5 font-mono text-xs uppercase tracking-[0.08em] text-primary">Stats</div>
        <h1 className="m-0 mb-4 font-head text-[clamp(32px,5.5vw,48px)] font-extrabold leading-[1.05] tracking-[-0.03em] text-foreground">
          How it is behaving, today.
        </h1>
        <p className="m-0 text-base leading-relaxed text-muted-foreground">
          Counted on every answer: whether retrieval grounded it or the whole repository did,
          whether the cache served it, and how long it took.
        </p>
      </section>

      <section className="mx-auto max-w-[1120px] space-y-6 border-t border-border px-6 py-14 lg:px-8">
        {!days || !today ? (
          <p className="m-0 text-center text-sm text-muted-foreground">
            Metrics are unavailable right now. Answering does not depend on them.
          </p>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border md:grid-cols-4">
              <Tile label="Answers today" value={String(today.answers)} />
              <Tile
                label="Grounded by retrieval"
                value={share(today.retrievalUsed, today.answers)}
                note={fallbacks ? `Fallbacks: ${fallbacks}` : undefined}
              />
              <Tile label="Served from cache" value={share(today.cached, today.answers)} />
              <Tile label="Latency p50 / p95" value={seconds(today.p50Ms)} note={`p95 ${seconds(today.p95Ms)}`} />
            </div>
            <Week days={days} />
            <p className="m-0 text-xs text-muted-foreground">
              Latency is measured from request to complete answer, including model time. Counters
              are kept for a week and are best-effort: a metrics outage never delays an answer.
            </p>
          </>
        )}
      </section>
    </SiteShell>
  )
}
