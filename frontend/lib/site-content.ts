/**
 * Retrieval quality as measured by `python -m eval.run_eval --real --ablate`:
 * 52 labelled questions over pallets/click and expressjs/express at pinned
 * commits, local bge-small embeddings. Each row adds one change to the row above.
 * Re-run the eval before editing a number here (D-53).
 */
export const RETRIEVAL_BENCHMARK = {
  questions: 52,
  repos: ["pallets/click", "expressjs/express"],
  steps: [
    { label: "Before — top-level chunks, keyword filter", recall1: 42.3, recall5: 67.3, mrr: 0.517 },
    { label: "Every line indexed, classes split into methods", recall1: 63.5, recall5: 90.4, mrr: 0.736 },
    { label: "BM25 sparse vectors replace the keyword filter", recall1: 73.1, recall5: 94.2, mrr: 0.815 },
    { label: "At most two chunks per file ahead of others", recall1: 73.1, recall5: 98.1, mrr: 0.824 },
  ],
  arms: [
    { label: "Dense only", recall1: 73.1, recall5: 94.2, mrr: 0.801 },
    { label: "BM25 only", recall1: 53.8, recall5: 94.2, mrr: 0.707 },
    { label: "Hybrid (RRF)", recall1: 73.1, recall5: 98.1, mrr: 0.824 },
  ],
}

/** The pipeline's final recall@5, quoted in the site's copy. */
export const HEADLINE_RECALL5 = RETRIEVAL_BENCHMARK.steps[RETRIEVAL_BENCHMARK.steps.length - 1].recall5

/**
 * Structured content for the marketing surfaces.
 *
 * Every landing/features section renders from these arrays so the JSX stays a
 * single template per section rather than repeated markup. Copy changes happen
 * here; layout changes happen in `components/site/`.
 */

export interface NavLink {
  href: string
  label: string
}

export interface PipelineStep {
  num: string
  title: string
  blurb: string
}

export interface FeatureGroup {
  tag: string
  title: string
  desc: string
  items: { title: string; desc: string }[]
}

export const NAV_LINKS: NavLink[] = [
  { href: "/#platform", label: "Product" },
  { href: "/#how-it-works", label: "How it works" },
  { href: "/features", label: "Features" },
  { href: "/docs", label: "Docs" },
]

/*
 * The five assurances in the strip above the footer. Each one is enforced by code
 * or configuration in this repository — a promise the code cannot keep does not
 * belong here. "Multiple LLMs, pluggable" contradicted D-3 (one provider, no
 * abstraction), and "never train on your code" depends on the model provider's
 * API tier, which is not this product's to promise.
 */
export const TRUST_ITEMS: { icon: string; title: string; note: string }[] = [
  { icon: "lock", title: "Read-only", note: "Public repositories only" },
  { icon: "shield", title: "Minimal OAuth scope", note: "read:user, nothing more" },
  { icon: "cpu", title: "Swappable embeddings", note: "Gemini or local fastembed" },
  { icon: "server", title: "Self-hostable", note: "Docker Compose & source" },
  { icon: "code", title: "Open source", note: "MIT License" },
]

/** Cards in the "Inside the workspace" row, each previewing a workspace surface. */
/*
 * Each card opens the first example repository's workspace, where the surface it
 * describes is live; they looked like links and led nowhere.
 */
export const MORE_PAGES: {
  title: string
  desc: string
  preview: "chat" | "graph" | "tree" | "sources" | "diagram"
  /** Query appended to the example workspace's URL. */
  query?: string
}[] = [
  {
    title: "Chat",
    desc: "Ask anything about the repo. Answers cite files and line ranges you can open.",
    preview: "chat",
  },
  {
    title: "Architecture",
    desc: "High-level module view with generated diagrams and explanations.",
    preview: "diagram",
  },
  {
    title: "Dependencies",
    desc: "What each dependency is for, and how the internal modules depend on each other.",
    preview: "graph",
  },
  {
    title: "Code Explorer",
    desc: "Explore the full tree with syntax highlighting and quick preview.",
    preview: "tree",
    query: "?file=lib%2Findex.js",
  },
  {
    title: "Sources",
    desc: "Every answer opens into the excerpts it was built from: file, lines and function.",
    preview: "sources",
  },
]

/** The selectable list beside the product mock. */
export const PLATFORM_POINTS: { id: string; title: string; icon: string; body: string }[] = [
  {
    id: "grounded",
    title: "Indexed whole, answered precisely",
    icon: "target",
    body: `The whole repository is parsed into functions and indexed once. Each question retrieves the ones that answer it — ${HEADLINE_RECALL5}% recall@5 on a ${RETRIEVAL_BENCHMARK.questions}-question benchmark — and every answer lists them.`,
  },
  {
    id: "more-than-source",
    title: "Reads more than source",
    icon: "files",
    body: "Code, Markdown, notebooks and configuration all feed the same context, and notebooks and PDFs render in place.",
  },
  {
    id: "warm",
    title: "Warm by default",
    icon: "zap",
    body: "A repository is ingested once and cached, so returning to it opens immediately instead of re-cloning.",
  },
  {
    id: "fallback",
    title: "Fast, with a fallback",
    icon: "gauge",
    body: "Groq answers when the question fits its limits; otherwise Gemini does, and takes over even mid-answer. Limits — 20 requests a day anonymous, 100 signed in — are enforced on the server, and a repeated question costs nothing.",
  },
]

/*
 * Repositories offered as one-click examples.
 *
 * Every entry must sit under MAX_REPO_SIZE_KB (10,000 KB by default), or the
 * chip hands the visitor a refusal instead of a demo. The previous list —
 * next.js, react, kubernetes, fastapi — measured 2,531,398 / 1,064,330 /
 * 1,510,599 / 53,301 KB respectively, so all four were rejected the moment the
 * ceiling was sized for the deployment tier (D-41).
 *
 * Chosen for a mix of languages, so tree-sitter's breadth is visible rather than
 * asserted, and for names a reviewer is likely to recognise. Also kept to a few
 * hundred chunks each: Gemini's free tier embeds 100 texts a minute, so
 * tiangolo/typer (2,592) and pallets/click (1,494) took 30+ minutes to index and
 * were replaced (D-77). express is one of the benchmark's two repositories.
 */
export const EXAMPLE_REPOS = [
  "expressjs/cors", // 243 KB, 45 chunks — JavaScript
  "chalk/chalk", // 1,093 KB, 63 chunks — TypeScript
  "expressjs/express", // 737 KB, 520 chunks — JavaScript
  "psf/requests", // 663 KB, 685 chunks — Python
]

export const PIPELINE_STEPS: PipelineStep[] = [
  {
    num: "01",
    title: "Ingest",
    blurb:
      "We clone the repo and read code, notebooks, docs and configs to build a complete context of your project.",
  },
  {
    num: "02",
    title: "Index",
    blurb:
      "Code is parsed with tree-sitter into function-level chunks, embedded and stored in a vector index. Re-indexing skips every file whose content hash is unchanged.",
  },
  {
    num: "03",
    title: "Interrogate",
    blurb:
      "Ask in plain language. Answers cite real paths and draw real diagrams, because they are derived from the source rather than recalled.",
  },
]

export const FOOTER_LINKS: NavLink[] = [
  { href: "/features", label: "Features" },
  { href: "/docs", label: "Documentation" },
  { href: "/docs#quickstart", label: "Quickstart" },
  { href: "/stats", label: "Live stats" },
  { href: "https://github.com/BharathiSen/codeatlas", label: "Source on GitHub" },
]

/** Who built this — the footer's credit line links here. */
export const AUTHOR = { name: "Bharathi", href: "https://github.com/BharathiSen" }

export const FEATURE_GROUPS: FeatureGroup[] = [
  {
    tag: "01 — Understanding",
    title: "Grounded comprehension",
    desc: "Answers come from the parts of the repository that matter, found by retrieval over all of it; analyses read the whole thing.",
    items: [
      { title: "Answers grounded in retrieved source", desc: "Each answer is built from the functions retrieval finds across the whole repository, and lists them." },
      { title: "Architecture summaries", desc: "A generated overview of how the system is structured, in plain language." },
      { title: "File-scoped explanations", desc: "Select any file and ask about it without losing the surrounding context." },
      { title: "Length-calibrated responses", desc: "Overviews stay short; technical questions get the depth they need." },
    ],
  },
  {
    tag: "02 — Structure",
    title: "Navigating the system",
    desc: "See how the pieces connect before you change any of them.",
    items: [
      { title: "API flow explanations", desc: "Trace a request through handlers, services, and data layers." },
      { title: "Mermaid diagram generation", desc: "Architecture and sequence diagrams generated directly from source." },
      { title: "Interactive file explorer", desc: "Browse the tree with the assistant alongside, sharing one context." },
      { title: "Rich file rendering", desc: "Source, Jupyter notebooks and PDFs all viewable in place." },
    ],
  },
  {
    tag: "03 — Onboarding",
    title: "Getting new contributors up to speed",
    desc: "Turn tribal knowledge into something anyone can read.",
    items: [
      { title: "Project structure walkthroughs", desc: "Ask what the project does and where to start reading." },
      { title: "README generation", desc: "Draft a professional README from what the repository actually contains." },
    ],
  },
  {
    tag: "04 — Operations",
    title: "Predictable and bounded",
    desc: "The workspace stays fast, and limits are enforced on the server.",
    items: [
      { title: "Warm repository cache", desc: "Ingestion happens once; repeat visits open from cache immediately." },
      { title: "Two-provider failover", desc: "Groq answers when the prompt fits; Gemini answers the rest and takes over when Groq is busy, so one provider's outage is not yours." },
    ],
  },
]

