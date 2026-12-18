<div align="center">
  <img src="docs/heroimage.png" alt="" width="1200" height="400" />

  <h1>CodeAtlas</h1>

  <p><strong>A RAG system for GitHub repositories, with measured retrieval.</strong><br/>
  Read a whole codebase the way you'd read a map — not one file at a time.</p>

  <p>
    <strong>98.1% recall@5</strong> on a 52-question benchmark ·
    <strong>95–98% fewer prompt tokens</strong> than whole-repository context ·
    <strong>261 + 80 tests</strong>
  </p>

  <p>
    <img alt="Next.js 15.5.31" src="https://img.shields.io/badge/Next.js-15.5.31-000?style=flat-square&logo=next.js" />
    <img alt="React 19" src="https://img.shields.io/badge/React-19-149ECA?style=flat-square&logo=react" />
    <img alt="TypeScript 5" src="https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript" />
    <img alt="FastAPI" src="https://img.shields.io/badge/FastAPI-retrieval-059669?style=flat-square&logo=fastapi&logoColor=white" />
    <img alt="Qdrant" src="https://img.shields.io/badge/Qdrant-vectors-DC244C?style=flat-square" />
    <img alt="MIT" src="https://img.shields.io/badge/License-MIT-10B981?style=flat-square" />
  </p>
  <p>
    <a href="https://codeatlas-webapp.vercel.app/"><strong>Live demo</strong></a> ·
    <a href="https://codeatlas-webapp.vercel.app/features">Features</a> ·
    <a href="https://codeatlas-webapp.vercel.app/stats">Live stats</a>
  </p>
</div>

<p align="center">
  <img src="docs/demo.gif" alt="CodeAtlas demo: mapping expressjs/cors, asking how its origin option works, opening the list of excerpts the answer used and one of them in the viewer, the pre-run Architecture analysis with its diagram, and the live stats page" width="100%" />
  <br/><sub>Recorded on the live site: map a repository → ask a question → see the excerpts it used → open one → Architecture analysis → live stats.</sub>
</p>

---

## Why

Most AI coding tools answer one file at a time, so the questions that matter in an unfamiliar codebase — *how does this fit together, what breaks if I change this* — are the ones they answer worst.

CodeAtlas is retrieval-augmented generation (RAG) over code. It ingests the **entire** repository, parses it with tree-sitter so retrieval units are whole functions, embeds them into a vector database (Qdrant), and answers from what hybrid search (dense embeddings + BM25) retrieves:

```
  repository ──▶ ingest ──▶ chunk ──▶ embed ──▶ retrieve ──▶ answer
                 (whole)    (AST)    (vector)   (hybrid)   (grounded)
```

- **Grounded, not recalled.** Every answer reports whether retrieval was used, lists the excerpts it was built from, and cites paths and line ranges that open in the viewer.
- **Whole-system by default.** Retrieval searches the whole repository, not the open file, and the six analyses read all of it.
- **Degrades instead of failing.** No vector store → whole-repository context. No database → conversations stop saving, everything else works.

---

## Retrieval, measured

52 labelled questions over [`pallets/click`](https://github.com/pallets/click) and [`expressjs/express`](https://github.com/expressjs/express) at pinned commits, tests included as distractors. A question scores when the file that answers it ranks in the top *k*. Each row adds one change, kept because it moved these numbers.

| Configuration | recall@1 | recall@5 | MRR |
| --- | ---: | ---: | ---: |
| Before — top-level AST chunks + keyword filter | 42.3% | 67.3% | 0.517 |
| Every line indexed, large classes split into methods | 63.5% | 90.4% | 0.736 |
| BM25 sparse vectors replace the keyword filter | 73.1% | 94.2% | 0.815 |
| At most two chunks per file ahead of others | **73.1%** | **98.1%** | **0.824** |

Measured and rejected: a cross-encoder reranker (recall@5 fell to 92.3%, +2.3 s per question) and weighted fusion. CI fails any change that drops hybrid recall@5 below 90%.

Retrieval sends **95–98% fewer prompt tokens** than whole-repository context (click: 246,613 → ~4,500 tokens per question; search p95 126 ms). Live per-stage latency and tokens saved on real answers are on [`/stats`](https://codeatlas-webapp.vercel.app/stats).

---

## Features

| | |
|---|---|
| **AST-aware chunking** | tree-sitter across 12 languages; one chunk per definition, large classes split into methods, every line covered |
| **Hybrid retrieval** | Dense vectors + BM25 sparse vectors over code-aware tokens, fused with Reciprocal Rank Fusion (k=60) |
| **Incremental indexing** | In the background on the ingestion service, from the code it fetched itself; per-file SHA — unchanged files are never re-embedded, stale vectors are deleted |
| **Grounded assistant** | Streams answers, cites real paths, draws Mermaid diagrams; each answer opens into the excerpts it used and names the model that wrote it; chat survives a reload |
| **Six repository analyses** | Architecture, Modules, API surface, Dependencies, Onboarding, Health — pre-run daily for the four example repositories, so they open instantly and free |
| **Three-pane workspace** | Explorer / viewer / assistant; code, Markdown, notebooks and PDFs render in place |
| **Tiered quota** | 20 AI requests/day anonymous, 100 signed in with GitHub (one-hour sessions, account picker) — atomic in Redis, **fails closed** |
| **Two providers, failover** | Groq (`gpt-oss-120b`) is tried first when the prompt fits its free 8,000-token request limit — first words in ~0.5 s — otherwise Gemini answers: primary key → secondary key → fallback model. An answer that dies mid-stream is regenerated; a plain-language reason when all fail |
| **Caching** | Repository data cached 6 h; a repeated question costs no model call and no quota |
| **Saved conversations** | Postgres, per user, ownership enforced in-query (optional) |
| **Observability** | One request id on every response and log line; daily answer metrics on `/stats`, including which provider answered and how fast |
| **MCP server** | Repository search for Claude Code, Claude Desktop or Cursor |

---

## Architecture

<div align="center">
  <img src="docs/codeatlas-arch.png" alt="CodeAtlas architecture — ingestion and tree-sitter chunking into Qdrant; questions through the Next.js API, hybrid retrieval and Groq-then-Gemini generation to a grounded answer; the FastAPI retrieval service; scheduled GitHub Actions; Redis, PostgreSQL and Qdrant" width="100%" />
</div>

**Two services, three stores.** The Python service exists because parsing and embedding are Python-shaped (tree-sitter, Qdrant client, embedding libraries) and CPU-bound. Next.js owns orchestration — quota, caching, prompt budget, persistence — and never talks to Qdrant directly.

- `/ingest/`, `/index/` and `/search/` spend money, so they require an `x-service-token` shared secret.
- The quota **fails closed**: if Redis is unreachable, requests get `503 quota_unavailable` rather than unbounded spend on a paid API.
- Answer caching excludes follow-ups and file-scoped questions — a confidently wrong cached answer costs more than the call it saves.
- Generation goes to **Groq first, Gemini as the backup**. Google's keys and models share one provider's capacity, so when it is overloaded they fail together; a second provider does not. Groq's free tier takes at most 8,000 tokens per request, answer included, so it answers when the prompt fits — small repositories and short trees — and Gemini answers the rest. Answers keep all 14 excerpts rather than being cut to fit Groq: on live questions Gemini answered in 2–4 s, close enough that more context is the better trade.

---

## Quickstart

**You'll need:** Node 20+ with pnpm · Python 3.10+ · Redis · a [Gemini API key](https://aistudio.google.com/app/apikey) (a free [Groq key](https://console.groq.com/keys) is optional and makes answers faster) · a GitHub PAT (**classic, no scopes** — only for the higher rate limit).

```bash
cd frontend && pnpm install && cd ..
pip install -r backend/requirements.txt
cp .env.example .env                                        # fill in the values

uvicorn main:app --reload --port 8000 --app-dir backend     # terminal 1
cd frontend && pnpm dev                                      # terminal 2
```

Open `http://localhost:3001` and paste a repository. Retrieval is optional for a first run; to enable it, `docker run -d -p 6333:6333 qdrant/qdrant`.

<details>
<summary><strong>Docker (full stack)</strong></summary>

```bash
cd docker && docker compose --env-file ../.env up --build
```

Web app, backend, Redis, Qdrant, Postgres, and a one-shot `migrate` service that runs before the web app. Served on **`http://localhost:3000`** (not 3001), so register that callback URL on your OAuth app if you want sign-in.
</details>

<details>
<summary><strong>Deploying</strong></summary>

| Piece | Host |
| --- | --- |
| Web app | **Vercel** Hobby, `frontend/` as the project root |
| Ingestion + retrieval | **Render**, declared in `render.yaml` |
| Redis — caches, quota, metrics | **Upstash** (`REDIS_URL`, `rediss://`) |
| PostgreSQL — conversations | **Neon** (`DATABASE_URL`) |
| Vector store | **Qdrant Cloud** (`QDRANT_URL`, `QDRANT_API_KEY`) |

`render.yaml` lists every variable. Set `NEXT_PUBLIC_APP_URL` and `AUTH_URL` to the public origin, register `<origin>/api/auth/callback/github` on the GitHub OAuth app, and set the backend's `CORS_ALLOWED_ORIGINS` to the same origin.

Migrations are run by hand before the first deploy and before any schema change (`sslmode=require` is mandatory):

```bash
cd frontend && DATABASE_URL='<neon-url>?sslmode=require' pnpm db:migrate
```

Render's free tier sleeps after 15 idle minutes, so an external scheduler (cron-job.org) requests `/ping` every 10 minutes — GitHub's scheduled workflows are too throttled to keep it awake. `.github/workflows/probe.yml` runs a daily end-to-end check of the live demo.
</details>

---

## Configuration

Every setting is an environment variable, all documented in `.env.example`. Required: `GEMINI_API_KEY`, `GITHUB_TOKEN`, `GITINGEST_API_URL`, `REDIS_URL`, `NEXT_PUBLIC_APP_URL`. Beyond a laptop, also `INGEST_SERVICE_TOKEN` and `AUTH_SECRET`.

**Optional, off cleanly when unset:** `QDRANT_URL` (retrieval) · `DATABASE_URL` (saved conversations) · `AUTH_GITHUB_ID`/`_SECRET` (sign-in) · `GEMINI_API_KEY_SECONDARY`, `GEMINI_FALLBACK_MODEL` and `GROQ_API_KEY` (failover) · `EMBEDDING_PROVIDER=local` (CPU embeddings via fastembed) · `AI_DAILY_LIMIT` / `AI_USER_DAILY_LIMIT` (quotas) · `TRUSTED_PROXY_HOPS` (set to 1 behind a load balancer).

---

## Use it from Claude or Cursor (MCP)

`backend/mcp_server.py` exposes `search_code(repo, query, limit?)` and `index_status(repo)` for any repository CodeAtlas has indexed:

```bash
claude mcp add codeatlas \
  -e GITINGEST_API_URL=http://localhost:8000 -e INGEST_SERVICE_TOKEN=<token> \
  -- python /path/to/codeatlas/backend/mcp_server.py
```

For Claude Desktop or Cursor, put the same command in the client's `mcpServers.codeatlas` config.

---

## Tests

```bash
cd frontend && pnpm typecheck && pnpm lint && pnpm test   # 261 unit tests
cd frontend && VITEST_INTEGRATION=true pnpm test          # 11, needs a real Postgres
cd backend  && python -m pytest -q                        # 80 unit tests
cd backend  && python -m eval.run_eval --real --ablate    # retrieval benchmark
```

No test calls a paid API. CI also builds all three Docker images and checks the web image starts and serves a request.

---

## Layout

```
frontend/      Next.js app — app/ (pages, API routes), components/, lib/ (GitHub, prompts, quota, auth, caching)
backend/       FastAPI service — chunking.py, embeddings.py, retrieval.py, mcp_server.py, eval/
database/      SQL migrations
docker/        Dockerfiles + compose stack
render.yaml    Render Blueprint for the backend
```

---

## Known limitations

- **The benchmark is small and self-labelled** — 52 questions over two repositories, using local `bge-small` embeddings rather than production's Gemini embeddings.
- **Public repositories only.** OAuth requests `read:user` and nothing more, deliberately.
- **Indexing is bounded by Gemini's free embedding quota** — 100 texts a minute and 1,000 a day, of which indexing takes 80%. A repository is searchable after about a minute per 80 chunks (psf/requests, 685 chunks: ~9 minutes), and at most ~800 chunks a day are indexed in total; a larger one finishes on later days. Until its index is complete, a repository's answers use a cut-down copy of the repository — a half-built index is never searched. A paid key lifts this with two settings.
- **Daily counters, not full observability** — no tracing, alerting or error reporting.
- **Free-tier hosting.** The first request after a long idle spell can take up to a minute.
- **Groq's free tier is small** — 8,000 tokens per request and 100 requests a day. A prompt that does not fit, or a question past those limits, is answered by Gemini (2–4 s measured on live questions).

Not built, and not claimed: reranking (measured worse) · agents · knowledge graphs · PR review · multi-repository search.

---

## Built here vs inherited

CodeAtlas began as a fork of an open-source project. **Inherited:** the Next.js workspace shell, the three-pane layout idea, `gitingest`-based ingestion and the original Gemini call. **Built here:** the entire retrieval service (AST chunking, hybrid search, incremental indexing), both evaluation harnesses and the benchmark, auth and tiered quotas, conversation persistence, caching, two-provider failover, the error envelope, request correlation, metrics, the MCP server, the design system and every test.

## License

MIT · Built with [Next.js](https://nextjs.org/), [shadcn/ui](https://ui.shadcn.com/), [tree-sitter](https://tree-sitter.github.io/tree-sitter/), [Qdrant](https://qdrant.tech/), [Drizzle ORM](https://orm.drizzle.team/), [gitingest](https://github.com/cyclotruc/gitingest), [Groq](https://groq.com/) and [Google Gemini](https://deepmind.google/technologies/gemini/).
