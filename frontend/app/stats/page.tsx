import type { Metadata } from "next"
import Link from "next/link"
import { SiteShell } from "@/components/site/site-shell"
import { CtaBand } from "@/components/site/cta-band"
import { FALLBACK_REASONS, PROVIDERS, readDailyStats, type DayStats, type Percentiles } from "@/lib/metrics"

export const metadata: Metadata = {
  title: "Stats - CodeAtlas",
  description: "Live answer metrics: grounding, cache hits, where answer time goes, and the prompt tokens retrieval saves.",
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

function thousands(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens)
}

/**
 * Where an answer's time goes. Each stage is timed from the start of the
 * request, so the rows nest and each row's growth over the one above is the
 * cost of that step.
 */
function Stages({ total }: { total: DayStats }) {
  const rows: Array<[label: string, note: string, value: Percentiles]> = [
    ["Retrieval search", "hybrid search in the vector store", total.stages.retrieval],
    ["Context ready", "+ repository cache read and prompt assembly", total.stages.context],
    ["First token", "+ the model starting to answer (streamed answers)", total.stages.firstToken],
    ["Complete answer", "+ the rest of generation", total],
  ]
  return (
    <div className="overflow-x-auto rounded-xl border border-border">
      <table className="w-full text-left text-[13px]">
        <thead>
          <tr className="text-muted-foreground">
            <th className="px-4 py-2 font-medium">Where the time goes</th>
            <th className="px-4 py-2 text-right font-medium">p50</th>
            <th className="px-4 py-2 text-right font-medium">p95</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, note, value]) => (
            <tr key={label} className="border-t border-border text-muted-foreground">
              <td className="px-4 py-2">
                <span className="text-foreground">{label}</span>
                <span className="ml-2 text-xs">{note}</span>
              </td>
              <td className="whitespace-nowrap px-4 py-2 text-right font-mono">{seconds(value.p50Ms)}</td>
              <td className="whitespace-nowrap px-4 py-2 text-right font-mono">{seconds(value.p95Ms)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const PROVIDER_LABELS: Record<(typeof PROVIDERS)[number], string> = {
  groq: "Groq",
  gemini: "Gemini",
}

/**
 * Who generated the answers, and how fast each was. Groq is asked first and
 * Gemini takes over when it refuses, so this is the evidence for that order.
 */
function Providers({ total }: { total: DayStats }) {
  // Answers from before providers were counted have none; zeros beside them read as broken.
  if (PROVIDERS.every((provider) => total.providers[provider].answers === 0)) {
    return (
      <p className="m-0 rounded-xl border border-border px-4 py-3 text-[13px] text-muted-foreground">
        <span className="text-foreground">Answered by</span> — which model wrote each answer is
        counted from 17 December 2026; no new answers have been counted yet.
      </p>
    )
  }
  return (
    <div className="overflow-x-auto rounded-xl border border-border">
      <table className="w-full whitespace-nowrap text-left text-[13px]">
        <thead>
          <tr className="text-muted-foreground">
            <th className="px-4 py-2 font-medium">Answered by</th>
            <th className="px-4 py-2 text-right font-medium">Answers</th>
            <th className="px-4 py-2 text-right font-medium">First words p50</th>
            <th className="px-4 py-2 text-right font-medium">Complete p50</th>
          </tr>
        </thead>
        <tbody className="font-mono">
          {PROVIDERS.map((provider) => {
            const stats = total.providers[provider]
            return (
              <tr key={provider} className="border-t border-border text-muted-foreground">
                <td className="px-4 py-2 font-sans text-foreground">{PROVIDER_LABELS[provider]}</td>
                <td className="px-4 py-2 text-right">{stats.answers}</td>
                <td className="px-4 py-2 text-right">{seconds(stats.firstToken.p50Ms)}</td>
                <td className="px-4 py-2 text-right">{seconds(stats.p50Ms)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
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
      {/* Phones: tighter cells, a short date and no Cached column, so the table fits the screen. */}
      <table className="w-full whitespace-nowrap text-left text-[13px] [&_td]:px-2 [&_th]:px-2 sm:[&_td]:px-4 sm:[&_th]:px-4">
        <thead>
          <tr className="text-muted-foreground">
            <th className="px-4 py-2 font-medium">
              Day<span className="hidden sm:inline"> (UTC)</span>
            </th>
            <th className="px-4 py-2 text-right font-medium">Answers</th>
            <th className="px-4 py-2 text-right font-medium">Grounded</th>
            <th className="hidden px-4 py-2 text-right font-medium sm:table-cell">Cached</th>
            <th className="px-4 py-2 text-right font-medium">p50</th>
            <th className="px-4 py-2 text-right font-medium">p95</th>
          </tr>
        </thead>
        <tbody className="font-mono">
          {days.map((day) => (
            <tr key={day.day} className="border-t border-border text-muted-foreground">
              <td className="px-4 py-2 text-foreground">
                <span className="hidden sm:inline">{day.day.slice(0, 5)}</span>
                {day.day.slice(5)}
              </td>
              <td className="px-4 py-2 text-right">{day.answers}</td>
              <td className="px-4 py-2 text-right">{share(day.retrievalUsed, day.answers)}</td>
              <td className="hidden px-4 py-2 text-right sm:table-cell">{share(day.cached, day.answers)}</td>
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
  const stats = await readDailyStats(7)
  const total = stats?.total
  const fallbacks = total
    ? FALLBACK_REASONS.filter((reason) => total.fallbacks[reason] > 0)
        .map((reason) => `${total.fallbacks[reason]} ${FALLBACK_LABELS[reason]}`)
        .join(" · ")
    : ""

  return (
    <SiteShell>
      <section className="mx-auto max-w-[760px] px-6 pb-10 pt-20 text-center lg:pt-24">
        <div className="mb-3.5 font-mono text-xs uppercase tracking-[0.08em] text-primary">Stats</div>
        <h1 className="m-0 mb-4 font-head text-[clamp(32px,5.5vw,48px)] font-extrabold leading-[1.05] tracking-[-0.03em] text-foreground">
          How it is behaving, this week.
        </h1>
        <p className="m-0 text-base leading-relaxed text-muted-foreground">
          Counted on every answer: whether retrieval grounded it or the whole repository did,
          whether the cache served it, and how long it took.
        </p>
      </section>

      <section className="mx-auto max-w-[1120px] space-y-6 border-t border-border px-6 py-14 lg:px-8">
        {!stats || !total ? (
          <p className="m-0 text-center text-sm text-muted-foreground">
            Metrics are unavailable right now. Answering does not depend on them.
          </p>
        ) : total.answers === 0 ? (
          // A free-tier demo can go a week without traffic. A table of zeros reads
          // as a broken page; say what happened and offer the way to change it.
          <>
            <p className="m-0 text-center text-sm text-muted-foreground">
              No answers in the last 7 days. Retrieval quality is measured offline as well — see{" "}
              <Link href="/features" className="text-primary underline-offset-4 hover:underline">
                how retrieval is measured
              </Link>
              .
            </p>
            <CtaBand
              title="Be the first answer this week"
              description="Map a public repository and ask it a question. It will show up here."
            />
          </>
        ) : (
          <>
            <div className="grid grid-cols-2 gap-px overflow-hidden rounded-xl border border-border bg-border md:grid-cols-4">
              <Tile label="Answers, 7 days" value={String(total.answers)} />
              <Tile
                label="Grounded by retrieval"
                value={share(total.retrievalUsed, total.answers)}
                note={fallbacks ? `Fallbacks: ${fallbacks}` : undefined}
              />
              <Tile label="Served from cache" value={share(total.cached, total.answers)} />
              <Tile label="Latency p50 / p95" value={seconds(total.p50Ms)} note={`p95 ${seconds(total.p95Ms)}`} />
            </div>
            <div className="grid gap-6 md:grid-cols-[2fr_1fr]">
              <Stages total={total} />
              <div className="overflow-hidden rounded-xl border border-border">
                <Tile
                  label="Prompt tokens saved by retrieval"
                  value={
                    total.groundedWholeRepoTokens > 0
                      ? `${Math.round((1 - total.groundedPromptTokens / total.groundedWholeRepoTokens) * 100)}%`
                      : "—"
                  }
                  note={
                    total.groundedWholeRepoTokens > 0
                      ? `${thousands(total.groundedPromptTokens)} tokens sent, where whole-repository prompts would have sent ${thousands(total.groundedWholeRepoTokens)}.`
                      : "Counted on answers grounded by retrieval."
                  }
                />
              </div>
            </div>
            <Providers total={total} />
            <Week days={stats.days} />
            <p className="m-0 text-xs text-muted-foreground">
              Latency is measured from request to complete answer, including model time; cache hits
              are counted in it but have no stages. Token counts are local estimates (about four
              characters a token), and the whole-repository figure is capped at the prompt budget,
              because that is what the fallback would send. Which model answered is counted from
              17 December 2026, and not for cache hits, so its total can be below the answer count. Counters are kept for a week and are
              best-effort: a metrics outage never delays an answer.
            </p>
          </>
        )}
      </section>
    </SiteShell>
  )
}
