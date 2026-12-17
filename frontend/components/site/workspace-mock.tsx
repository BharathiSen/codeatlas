import {
  BookOpen,
  Boxes,
  ChevronRight,
  FolderTree,
  GitBranch,
  MessageSquare,
  Network,
  Share2,
  Webhook,
} from "lucide-react"
import { LogoMark } from "@/components/site/logo-mark"
import { HEADLINE_RECALL5, RETRIEVAL_BENCHMARK } from "@/lib/site-content"

/*
 * Every surface and figure below exists in the product. The repository is one of
 * the landing page's own example chips, and the numbers are from the production
 * deployment: 17 files, 14 retrieved for one answer (D-50), and 45 chunks indexed
 * as of 2026-12-16 (24 on 2026-12-06, before the chunker changed). The previous mock showed vercel/next.js as "Indexed" with
 * 45,321 files — a 2.5 GB repository the 10 MB limit refuses (D-41) — and a
 * 1,000-request quota the product has never had.
 */
const SIDEBAR_ITEMS = [
  { label: "Assistant", icon: MessageSquare, active: true },
  { label: "Files", icon: FolderTree, active: false },
  { label: "Architecture", icon: Share2, active: false },
  { label: "Modules", icon: Boxes, active: false },
  { label: "API Explorer", icon: Webhook, active: false },
  { label: "Dependencies", icon: Network, active: false },
  { label: "Onboarding", icon: BookOpen, active: false },
]

const STATS = [
  { label: "Chunks indexed", value: "45", note: "tree-sitter + windowed" },
  { label: "Retrieved", value: "14", note: "chunks for this answer" },
  { label: "Fusion", value: "RRF", note: "dense + keyword, k = 60" },
  { label: "Re-index", value: "0 embeds", note: "unchanged files skipped" },
]

const MODULES = ["lib/index.js", "test/", "package.json", "README.md", "HISTORY.md", ".github/"]

/**
 * Illustrative product imagery of the repository workspace. Static by design —
 * this is a picture of the product, not a live view of it — but every value in
 * it is real.
 */
export function WorkspaceMock() {
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex min-h-[420px] flex-col sm:flex-row">
        {/* Sidebar */}
        <div className="flex-none border-b border-border p-4 sm:w-[190px] sm:border-b-0 sm:border-r">
          <div className="mb-4 px-1">
            <LogoMark />
          </div>

          <div className="mb-1 flex items-center gap-2 rounded-md px-2 py-1.5 font-mono text-[11px] text-muted-foreground">
            <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-primary" />
            expressjs/cors
          </div>
          <div className="mb-4 flex items-center gap-2 rounded-md px-2 py-1.5 font-mono text-[11px] text-faint">
            <GitBranch className="h-3 w-3" aria-hidden="true" />
            master
          </div>

          <ul className="flex list-none flex-col gap-0.5 p-0">
            {SIDEBAR_ITEMS.map((item) => (
              <li
                key={item.label}
                className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-xs ${
                  item.active
                    ? "border border-primary/25 bg-primary/[0.10] text-foreground"
                    : "text-muted-foreground"
                }`}
              >
                <item.icon
                  className={`h-3.5 w-3.5 ${item.active ? "text-primary" : ""}`}
                  aria-hidden="true"
                />
                <span className="flex-1 truncate">{item.label}</span>
                <ChevronRight className="h-3 w-3 text-faint" aria-hidden="true" />
              </li>
            ))}
          </ul>
        </div>

        {/* Main panel */}
        <div className="min-w-0 flex-1 p-5">
          <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="mb-1 text-[13px] text-muted-foreground">Assistant</div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-head text-xl font-bold text-foreground">expressjs/cors</span>
                <span className="rounded border border-primary/30 bg-primary/[0.10] px-2 py-0.5 font-mono text-[10px] text-primary">
                  Indexed
                </span>
              </div>
              <div className="mt-1 font-mono text-[11px] text-faint">
                JavaScript · 17 files · 243 KB
              </div>
            </div>

            <div className="w-full max-w-[210px] rounded-lg border border-border p-3">
              <div className="mb-1.5 flex items-baseline justify-between">
                <span className="text-[11px] text-muted-foreground">Retrieval recall@5</span>
              </div>
              <div className="mb-1.5 font-mono text-[13px] text-foreground">{HEADLINE_RECALL5}%</div>
              <div className="h-1 overflow-hidden rounded-full bg-surface-raised">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-[#8b5cf6] to-[#7c3aed]"
                  style={{ width: `${HEADLINE_RECALL5}%` }}
                />
              </div>
              <div className="mt-1.5 font-mono text-[10px] text-faint">
                {RETRIEVAL_BENCHMARK.questions} labelled questions
              </div>
            </div>
          </div>

          <div className="mb-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
            <div className="rounded-lg border border-border p-4">
              <div className="mb-2 text-[12px] font-medium text-foreground">
                How does the origin option pick Access-Control-Allow-Origin?
              </div>
              <p className="m-0 text-[11px] leading-relaxed text-muted-foreground">
                <span className="font-mono text-primary">configureOrigin</span> in{" "}
                <span className="font-mono text-primary">lib/index.js</span> sends{" "}
                <span className="font-mono">*</span> for a missing or wildcard origin, a fixed
                value for a string, and otherwise reflects the request origin when{" "}
                <span className="font-mono">isOriginAllowed</span> accepts it — adding{" "}
                <span className="font-mono">Vary: Origin</span>.
              </p>
            </div>

            {/* Module graph */}
            <div className="rounded-lg border border-border p-4">
              <div className="flex flex-wrap gap-1.5">
                {MODULES.map((m, i) => (
                  <span
                    key={m}
                    className={`rounded border px-2 py-1 font-mono text-[10px] ${
                      i % 3 === 0
                        ? "border-primary/30 bg-primary/[0.08] text-primary"
                        : "border-border text-muted-foreground"
                    }`}
                  >
                    {m}
                  </span>
                ))}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-border bg-border lg:grid-cols-4">
            {STATS.map((stat) => (
              <div key={stat.label} className="bg-card p-3">
                <div className="mb-1 text-[10px] text-faint">{stat.label}</div>
                <div className="font-mono text-[15px] text-foreground">{stat.value}</div>
                <div className="mt-0.5 text-[10px] text-faint">{stat.note}</div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}
