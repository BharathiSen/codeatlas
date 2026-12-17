/**
 * Content for the documentation reader at `/docs`.
 *
 * Sections render from this array so the page holds one template rather than
 * repeated markup. Everything here describes the project as it actually is —
 * the real environment variables, routes and commands.
 */

export interface DocBlock {
  kind: "p" | "h3" | "code" | "list"
  text?: string
  lines?: string[]
}

export interface DocSection {
  id: string
  title: string
  group: string
  blocks: DocBlock[]
}

export const DOC_SECTIONS: DocSection[] = [
  {
    id: "quickstart",
    title: "Quickstart",
    group: "Getting Started",
    blocks: [
      {
        kind: "p",
        text: "CodeAtlas runs as two services: a Next.js web application and a Python ingestion and retrieval service. Both need to be running before you can map a repository; a Qdrant vector store is optional, and without it answers fall back to whole-repository context.",
      },
      { kind: "h3", text: "1. Install dependencies" },
      {
        kind: "code",
        lines: [
          "cd frontend && pnpm install",
          "pip install -r backend/requirements.txt",
        ],
      },
      { kind: "h3", text: "2. Configure the environment" },
      { kind: "code", lines: ["cp .env.example .env"] },
      {
        kind: "p",
        text: "The env file lives at the repository root and is shared by both services. frontend/next.config.mjs loads it explicitly, since Next.js otherwise only reads env files from its own directory.",
      },
      {
        kind: "p",
        text: "Fill in a Gemini API key, a GitHub token, the ingestion service URL and a Redis connection string. To enable retrieval, start Qdrant with docker run -d -p 6333:6333 qdrant/qdrant. See Configuration below.",
      },
      { kind: "h3", text: "3. Run both services" },
      {
        kind: "code",
        lines: [
          "# terminal 1 — ingestion service",
          "uvicorn main:app --reload --port 8000 --app-dir backend",
          "",
          "# terminal 2 — web application",
          "cd frontend && pnpm dev",
        ],
      },
      {
        kind: "p",
        text: "Open http://localhost:3001, paste a public GitHub repository, and the workspace opens at /{owner}/{name}. The Docker Compose stack in docker/ runs everything, including Qdrant and Postgres, and serves on port 3000.",
      },
    ],
  },
  {
    id: "requirements",
    title: "Requirements",
    group: "Getting Started",
    blocks: [
      {
        kind: "list",
        lines: [
          "Node.js 20 or newer, with pnpm",
          "Python 3.10 or newer (CI and production use 3.11)",
          "A Redis instance — backs the repository cache, the answer cache and the request quota",
          "A Google Gemini API key",
          "A classic GitHub personal access token with no scopes ticked — CodeAtlas reads public repositories only, so the token exists purely for the higher rate limit",
          "Optional: Qdrant for retrieval, PostgreSQL for saved conversations",
        ],
      },
    ],
  },
  {
    id: "concepts",
    title: "Core concepts",
    group: "Getting Started",
    blocks: [
      { kind: "h3", text: "Whole-repository ingestion" },
      {
        kind: "p",
        text: "CodeAtlas ingests the entire repository in a single pass rather than reading one file at a time. The full tree and file contents are cached and become the context every answer is grounded in.",
      },
      { kind: "h3", text: "Retrieval" },
      {
        kind: "p",
        text: "After ingestion, the repository is parsed with tree-sitter into definition-level chunks across 12 languages (a large class is split into its methods, and the code between definitions is kept too), with a windowed fallback for prose and unparsed files. Each chunk is stored in Qdrant as a dense embedding and a BM25 sparse vector. Each question runs both searches and fuses the two rankings with Reciprocal Rank Fusion. Re-indexing skips every file whose content hash is unchanged.",
      },
      {
        kind: "p",
        text: "If the vector store is unreachable or the repository is not indexed yet, the answer is built from whole-repository context instead — and every response reports which happened in usage.retrieval.",
      },
      { kind: "h3", text: "The workspace" },
      {
        kind: "p",
        text: "Each repository opens a three-pane workspace: a file explorer, a viewer that renders source, notebooks and PDFs, and the assistant. All three share one context.",
      },
      { kind: "h3", text: "Warm cache" },
      {
        kind: "p",
        text: "Ingestion happens once and the result is cached in Redis for six hours, so returning to a repository opens immediately instead of re-ingesting.",
      },
    ],
  },
  {
    id: "mapping",
    title: "Mapping a repository",
    group: "Usage",
    blocks: [
      {
        kind: "p",
        text: "Enter a repository as a full GitHub URL or as owner/name. CodeAtlas ingests it, caches the result, then routes you to its workspace.",
      },
      { kind: "code", lines: ["github.com/expressjs/cors", "expressjs/cors"] },
      {
        kind: "p",
        text: "Ingestion runs inline and is bounded at 120 seconds. Repositories above MAX_REPO_SIZE_KB (10 MB on the hosted deployment) are refused before any work starts, with the actual size in the message. Indexing then continues in the background; until it finishes, questions are answered from whole-repository context.",
      },
    ],
  },
  {
    id: "asking",
    title: "Asking questions",
    group: "Usage",
    blocks: [
      {
        kind: "p",
        text: "The assistant is scoped to the open repository and rewards architectural questions over lookups.",
      },
      {
        kind: "list",
        lines: [
          "Explain the project structure and what it does",
          "Draw the request flow as a sequence diagram",
          "What are the main dependencies, and why is each one here?",
          "Which files would I need to touch to add X?",
          "Explain this file — with a file selected in the explorer",
        ],
      },
      {
        kind: "p",
        text: "Architecture questions return Mermaid diagrams, drawn in place. Selecting a file first scopes the question to that file. Answers cite repository paths that open in the viewer.",
      },
      {
        kind: "p",
        text: "Each caller gets 20 questions a day, or 100 when signed in with GitHub. A repeated question is served from the answer cache and costs nothing.",
      },
    ],
  },
  {
    id: "configuration",
    title: "Configuration",
    group: "Reference",
    blocks: [
      {
        kind: "p",
        text: "Every setting is an environment variable. Leave an optional variable unset and its feature switches off cleanly — no identifier is hardcoded anywhere.",
      },
      { kind: "h3", text: "Required" },
      {
        kind: "list",
        lines: [
          "GEMINI_API_KEY — the answering model",
          "GITHUB_TOKEN — repository metadata and file reads",
          "GITINGEST_API_URL — base URL of the ingestion service",
          "REDIS_URL — repository cache, answer cache and quota store",
          "NEXT_PUBLIC_APP_URL — public base URL of this deployment",
        ],
      },
      { kind: "h3", text: "Optional" },
      {
        kind: "list",
        lines: [
          "QDRANT_URL / QDRANT_API_KEY — the vector store; unset, retrieval is off and answers use whole-repository context",
          "INGEST_SERVICE_TOKEN — shared secret guarding the ingestion service's paid endpoints; required once it has a public URL",
          "EMBEDDING_PROVIDER — gemini (default) or local, for no-quota CPU embeddings via fastembed",
          "DATABASE_URL — PostgreSQL for saved conversations",
          "AUTH_SECRET, AUTH_GITHUB_ID, AUTH_GITHUB_SECRET — GitHub sign-in, which raises the daily quota",
          "GEMINI_API_KEY_SECONDARY — failover key used when the primary is rate-limited",
          "TRUSTED_PROXY_HOPS — set to 1 behind a load balancer, or every anonymous caller shares one quota bucket",
          "NEXT_PUBLIC_CODEATLAS_REPO_OWNER / _NAME — shows a star count in the workspace header",
          "NEXT_PUBLIC_RYBBIT_SITE_ID — enables analytics; blank disables it",
        ],
      },
    ],
  },
  {
    id: "api",
    title: "API reference",
    group: "Reference",
    blocks: [
      {
        kind: "p",
        text: "Routes return a { success, data?, error?, code?, requestId } envelope; code is a stable machine-readable error, and requestId is also sent as the x-request-id header. Routes are not versioned. Spending routes read the caller's identity only to pick a quota bucket; sign-in is optional.",
      },
      { kind: "h3", text: "POST /api/collect-repo-data" },
      {
        kind: "p",
        text: "Ingests a repository or serves it from cache, then starts indexing in the background. Accepts { username, repo, force_refresh? }. Returns { success, cached, data }. Refuses private (403), missing (404) and oversized (413) repositories, and limits how many uncached repositories one caller can map per hour (429).",
      },
      { kind: "h3", text: "POST /api/gemini" },
      {
        kind: "p",
        text: "The answering endpoint. Accepts { username, repo, query, filePath?, fetchOnlyCurrentFile?, history?, stream?, conversationId? } and returns { success, response, cached, rateLimit, usage, conversationId }. usage.retrieval is { used: true, chunks, sources } — sources lists each excerpt's path, symbol and line range — or { used: false, reason }; usage.answeredBy names the provider and model that generated the answer. With stream: true the response is NDJSON chunk events followed by a done event. Responds 429 when the daily quota is exhausted and 503 quota_unavailable when the quota store is unreachable — it fails closed.",
      },
      { kind: "h3", text: "GET /api/index-status" },
      {
        kind: "p",
        text: "Indexing progress for ?username=&repo=: { indexed, chunks, available }. Read-only and free.",
      },
      { kind: "h3", text: "GET /api/file-content" },
      {
        kind: "p",
        text: "Fetches a single file by ?path=&username=&repo=. Binary files are returned base64-encoded for the client to decode.",
      },
      { kind: "h3", text: "GET /api/rate-limit" },
      {
        kind: "p",
        text: "Returns the caller's current quota without incrementing it.",
      },
      { kind: "h3", text: "GET /api/conversations" },
      {
        kind: "p",
        text: "Saved conversations for a repository, for the signed-in user; an empty list when signed out. GET or DELETE /api/conversations/{id} reads or removes one, with ownership enforced in the query.",
      },
    ],
  },
  {
    id: "architecture",
    title: "Architecture",
    group: "Reference",
    blocks: [
      {
        kind: "p",
        text: "The Next.js application owns orchestration: quota, caching, the prompt token budget, persistence and sign-in. The Python service owns ingestion, tree-sitter parsing, embeddings and the Qdrant index; the web application never talks to Qdrant directly, and the two communicate server-to-server behind a shared service token.",
      },
      {
        kind: "p",
        text: "Redis holds the repository cache, answer cache and quota counters; PostgreSQL holds saved conversations; Qdrant holds one collection of chunks filtered by repository. Each optional store degrades cleanly when absent. The README has the architecture diagram and the known limitations.",
      },
    ],
  },
]

export const DOC_GROUPS = ["Getting Started", "Usage", "Reference"] as const
