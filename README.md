<div align="center">
  <img src="docs/heroimage.png" alt="" width="1200" height="400" />

  <h1>CodeAtlas</h1>

  <p><strong>An AI-powered Repository Intelligence Platform.</strong><br/>
  Read a whole codebase the way you'd read a map — not one file at a time.</p>

  <p>
    <img alt="Next.js 15.3.6" src="https://img.shields.io/badge/Next.js-15.3.6-000?style=flat-square&logo=next.js" />
    <img alt="React 19" src="https://img.shields.io/badge/React-19-149ECA?style=flat-square&logo=react" />
    <img alt="TypeScript 5" src="https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square&logo=typescript" />
    <img alt="FastAPI" src="https://img.shields.io/badge/FastAPI-retrieval-059669?style=flat-square&logo=fastapi&logoColor=white" />
    <img alt="Qdrant" src="https://img.shields.io/badge/Qdrant-vectors-DC244C?style=flat-square" />
    <img alt="MIT" src="https://img.shields.io/badge/License-MIT-10B981?style=flat-square" />
  </p>
  <p>
    <a href="https://codeatlas-webapp.vercel.app/"><strong>Live demo</strong></a> ·
    <a href="https://codeatlas-webapp.vercel.app/features">How retrieval is measured</a> ·
    <a href="https://codeatlas-webapp.vercel.app/stats">Live stats</a><br/>
    <sub>Free-tier hosting: the first request after a quiet spell can take up to a minute while the instance wakes.</sub>
  </p>
</div>

---

## Retrieval, measured

52 labelled questions over [`pallets/click`](https://github.com/pallets/click) and [`expressjs/express`](https://github.com/expressjs/express) at pinned commits, tests included as distractors. A question scores when the file that answers it ranks in the top *k*. Each row adds one change; each change was kept because it moved these numbers.

| Configuration | recall@1 | recall@5 | MRR |
| --- | ---: | ---: | ---: |
| Before — top-level AST chunks + keyword filter | 42.3% | 67.3% | 0.517 |
| Every line indexed, large classes split into methods | 63.5% | 90.4% | 0.736 |
| BM25 sparse vectors replace the keyword filter | 73.1% | 94.2% | 0.815 |
| At most two chunks per file ahead of others | **73.1%** | **98.1%** | **0.824** |

Measured and rejected: a cross-encoder reranker (recall@5 fell to 92.3%, +2.3 s per question on CPU) and weighted fusion (traded recall@5 for recall@1). Reproduce with `python -m eval.run_eval --real --ablate`; CI fails a change that drops hybrid recall@5 below 90%. Numbers use local `bge-small` embeddings — see [Known limitations](#known-limitations).

What retrieval costs, from the same run (14 chunks per question, ~4 characters a token):

| Repository | Whole corpus | Retrieved context (mean · p95) | Saved | Search p50 · p95 |
| --- | ---: | ---: | ---: | ---: |
| `pallets/click` | 246,613 tok | 4,474 · 6,391 tok | 98.2% | 107 · 126 ms |
| `expressjs/express` | 131,878 tok | 5,859 · 7,250 tok | 95.6% | 37 · 53 ms |

Live per-stage latency (search, prompt ready, first token, complete) and the tokens saved on real answers are on [`/stats`](https://codeatlas-webapp.vercel.app/stats).

---

## The problem

Dropping into an unfamiliar repository is archaeology. You open files semi-randomly, guess at module boundaries from directory names, and rebuild the author's intent from identifiers. The understanding you assemble is expensive, private, and gone the moment you switch projects.

Most AI coding tools make this worse, not better. They answer one file at a time, so the questions that actually matter — *how does this fit together, what breaks if I change this, why is it built this way* — are exactly the ones they answer worst.

## The approach

CodeAtlas ingests the **entire** repository in one pass — source, tree, documentation — parses it with tree-sitter so retrieval units are whole functions rather than arbitrary character windows, and answers against what it retrieves.

```
  repository ──▶ ingest ──▶ chunk ──▶ embed ──▶ retrieve ──▶ answer
                 (whole)    (AST)    (vector)   (hybrid)   (grounded)
```

Three properties follow:

- **Grounded, not recalled.** Answers derive from the code in front of us, not from what projects like this usually look like. Every answer reports whether retrieval was used, and cites paths you can open.
- **Whole-system by default.** The unit of understanding is the repository, not the file.
- **Degrades instead of failing.** Vector store unavailable → falls back to whole-repository context. Database absent → conversations stop persisting, everything else works. Retrieval improves answers; it is never the reason there is no answer.

---

## What's in the box

| | |
|---|---|
| **Whole-repository ingestion** | Full tree and contents in one pass, size-gated before spending, cached 6h |
| **AST-aware chunking** | tree-sitter across 12 languages; one chunk per definition, large classes split into methods, every line covered |
| **Hybrid retrieval** | Dense vectors + BM25 sparse vectors over code-aware tokens, fused with Reciprocal Rank Fusion (k=60) |
| **Incremental indexing** | Per-file SHA — unchanged files are never re-embedded, stale vectors are deleted |
| **Grounded assistant** | Cites real paths that resolve to the viewer; draws Mermaid diagrams for architecture questions |
| **Six repository analyses** | Architecture, Modules, API surface, Dependencies, Onboarding, Insights |
| **Three-pane workspace** | Resizable explorer / viewer / assistant; code, notebooks and PDFs render in place |
| **Tiered quota** | 20/day anonymous, 100/day signed in — atomic in Redis, **fails closed** |
| **Saved conversations** | Postgres-backed, per user, with ownership enforced in-query (optional) |
| **Answer + repo caching** | A repeated question costs no model call and no quota |
| **Request correlation** | One request id on every response body, header and log line |
| **Live metrics** | Answers, retrieval vs fallback, cache hits and p50/p95 latency per day on `/stats` |
| **Evaluated retrieval** | recall@k and MRR on 52 labelled questions over two pinned real repositories, with ablations, gated in CI |

---

## Architecture

<div align="center">
  <img src="docs/codeatlas-arch.png" alt="CodeAtlas architecture — browser clients, the Next.js API orchestration layer, the control plane, the Python FastAPI retrieval service, Redis, PostgreSQL, Qdrant, external GitHub and Gemini APIs, and the end-to-end question flow" width="100%" />
</div>

**Two services, three stores, one external vector database.**

The Python service is separate because the work is Python-shaped: `tree-sitter`, the Qdrant client and the embedding libraries are all first-class there, and parsing is CPU-bound. The Next.js side owns orchestration — quota, caching, prompt budget, persistence — and never talks to Qdrant directly.

Boundaries worth knowing:

- `/ingest/`, `/index/` and `/search/` spend money, so they sit behind an `x-service-token` shared secret. That is defence-in-depth locally, where nothing is published, and the *only* control once the backend has a public URL.
- The quota **fails closed**. If Redis is unreachable, requests are refused with `503 quota_unavailable` rather than run without an enforceable ceiling — unbounded spend in front of a paid API is worse than downtime.
- Answer caching is deliberately conservative: follow-ups and file-scoped questions are excluded, because a confidently wrong cached answer is a worse trade than the call it saves.

---

## Quickstart

**You'll need:** Node 20+ with pnpm · Python 3.10+ · a Redis instance · a [Gemini API key](https://aistudio.google.com/app/apikey) · a GitHub PAT (**classic, no scopes ticked** — CodeAtlas only reads public repos, so the token is purely for the higher rate limit).

```bash
# 1 — install
cd frontend && pnpm install && cd ..
pip install -r backend/requirements.txt

# 2 — configure (repo root; one file shared by both services)
cp .env.example .env           # then fill in the values

# 3 — run both services
uvicorn main:app --reload --port 8000 --app-dir backend   # terminal 1
cd frontend && pnpm dev                                    # terminal 2
```

Open `http://localhost:3001`, paste a repository, and the workspace opens at `/{owner}/{name}`.

Retrieval is optional for a first run — without Qdrant the app falls back to whole-repository context and still answers. To enable it: `docker run -d -p 6333:6333 qdrant/qdrant`.

<details>
<summary><strong>Docker (full stack)</strong></summary>

```bash
cd docker
docker compose --env-file ../.env up --build
```

Six containers: the web app, the ingestion/retrieval backend, Redis, Qdrant, Postgres, and a one-shot `migrate` service that applies `database/migrations` and exits **before** the web app starts. Only the web app is published — on **`http://localhost:3000`**, not 3001; `pnpm dev` uses 3001 so the two can run side by side.

Sign-in does not work against the Docker stack unless your OAuth app's callback is registered for port 3000 — the stack publishes 3000, while `pnpm dev` uses 3001, and the callback URL must match whichever one you are signing in against.
</details>

<details>
<summary><strong>Deploying</strong></summary>

The live deployment is split across four free tiers:

| Piece | Host |
| --- | --- |
| Web app (Next.js) | **Vercel** Hobby, `frontend/` as the project root |
| Ingestion + retrieval (FastAPI) | **Render**, declared in `render.yaml` |
| Redis — caches, quota, metrics | **Upstash** (`rediss://` URL in `REDIS_URL`) |
| PostgreSQL — saved conversations | **Neon** (`DATABASE_URL`) |
| Vector store | **Qdrant Cloud** (`QDRANT_URL`, `QDRANT_API_KEY`) |

`render.yaml` lists every variable each side needs. Set `NEXT_PUBLIC_APP_URL` and `AUTH_URL` on Vercel to its public origin, register `<origin>/api/auth/callback/github` on the GitHub OAuth app, and set `CORS_ALLOWED_ORIGINS` on the backend to the same origin.

Migrations are **not** run automatically. Apply them by hand before the first deploy, and before any version that depends on a schema change:

```bash
cd frontend
DATABASE_URL='<neon-connection-string>?sslmode=require' pnpm db:migrate
```

`sslmode=require` is mandatory — drizzle-kit passes no TLS options of its own, and its progress spinner swallows the resulting error.

The free backend sleeps after 15 minutes idle and takes about a minute to wake, so `.github/workflows/probe.yml` pings it every 10 minutes; as the only free Render service it can run all month within Render's 750 hours. The same workflow runs a daily end-to-end probe of the live demo.
</details>

---

## Configuration

Every setting is an environment variable. `.env.example` documents all of them; these are the ones without which nothing runs:

| Variable | Purpose |
|---|---|
| `GEMINI_API_KEY` | Answering model and embeddings |
| `GITHUB_TOKEN` | Repository metadata and file reads |
| `GITINGEST_API_URL` | Where the ingestion service lives (compose sets this itself) |
| `REDIS_URL` | Repository cache **and** quota store (compose sets this itself) |
| `NEXT_PUBLIC_APP_URL` | This deployment's public base URL |

**Deploying beyond a laptop** needs three more: `INGEST_SERVICE_TOKEN` (without it the backend's paid endpoints are unauthenticated), `AUTH_SECRET` (whenever sign-in is configured), and `POSTGRES_PASSWORD` (it defaults to `codeatlas`).

**Optional, and off cleanly when unset:** `QDRANT_URL` (retrieval) · `DATABASE_URL` (saved conversations) · `AUTH_GITHUB_ID`/`_SECRET` (sign-in) · `GEMINI_API_KEY_SECONDARY` (failover) · `EMBEDDING_PROVIDER=local` (no-quota CPU embeddings via fastembed) · `TRUSTED_PROXY_HOPS` (set to 1 behind a load balancer, or every anonymous caller shares one quota bucket).

No identifier is hardcoded anywhere — leave a variable unset and its feature switches off cleanly.

---

## Use it from Claude or Cursor (MCP)

`backend/mcp_server.py` exposes repository search as an [MCP](https://modelcontextprotocol.io) server, so a coding agent can search any repository CodeAtlas has indexed:

| Tool | Returns |
| --- | --- |
| `search_code(repo, query, limit?)` | Best-matching functions/classes/sections, each as `path:start-end — symbol` with its code |
| `index_status(repo)` | Whether the repository is indexed, and how many chunks it holds |

It talks to the ingestion service over HTTP, so it needs only that service's URL and token (`pip install -r backend/requirements.txt` first):

```bash
claude mcp add codeatlas \
  -e GITINGEST_API_URL=http://localhost:8000 -e INGEST_SERVICE_TOKEN=<token> \
  -- python /path/to/codeatlas/backend/mcp_server.py
```

For Claude Desktop or Cursor, the same command goes in the client's MCP config (`mcpServers.codeatlas`: `command`, `args`, `env`). A repository is indexed when it is mapped in the web app; the server only searches.

---

## Asking good questions

The assistant is scoped to the open repository. It rewards architectural questions:

```
Explain the project structure and what it does
Draw the request flow as a sequence diagram
What are the main dependencies, and why is each one here?
Which files would I need to touch to add X?
Explain this file            ← with a file selected in the explorer
```

Quick-prompt buttons cover the common ones. The first is context-aware: it becomes *Explain this file* whenever a file is open.

---

## Tests

```bash
cd frontend && pnpm test                              # 174 unit tests
cd frontend && VITEST_INTEGRATION=true pnpm test      # 11, needs a real Postgres
cd backend  && python -m pytest -q                    # 65 unit tests
cd backend  && python -m eval.run_eval                # retrieval recall@k + MRR, synthetic fixture
cd backend  && python -m eval.run_eval --real --ablate # pinned real repositories, each arm alone
```

No test makes a paid API call or needs a running service — except the integration suite (real Postgres, also run in CI against a service container) and the opt-in answer-quality eval, which is **billable** and excluded from CI by design.

CI additionally builds all three Docker images and asserts the web image **starts and serves a request**. Two production blockers once reached `main` having passed every other gate.

---

## Layout

```
frontend/           Next.js web application
  app/              App Router — pages and API route handlers
  components/       Workspace panes, viewers, site sections, shadcn/ui primitives
  lib/              GitHub client, prompt assembly, caching, quota, auth, persistence
  eval/             Answer-quality harness (billable, opt-in)
backend/            FastAPI ingestion + retrieval service
  chunking.py       tree-sitter parsing and chunk boundaries
  embeddings.py     Gemini or local fastembed, behind one interface
  retrieval.py      Qdrant, hybrid search, RRF fusion, incremental indexing
  mcp_server.py     MCP server: repository search for Claude / Cursor
  eval/             Retrieval-quality harness (runs in CI)
database/           Checked-in SQL migrations
docker/             Dockerfiles + compose stack
docs/               Architecture diagrams and images
render.yaml         Render Blueprint for the backend (web app: Vercel)
.env                Shared configuration for both services
```

---

## Known limitations

Measured, not guessed:

- **The benchmark is small and self-labelled.** 52 questions over two repositories, labelled by reading the source at a pinned commit. It separates configurations clearly; it is not a published dataset, and its numbers use local `bge-small` embeddings rather than the Gemini embeddings production runs.
- **Fusion helps ranking depth, not the top hit.** Hybrid and dense-only tie at recall@1 (73%); BM25 earns its place at recall@3 and @5.
- **BM25 length normalisation is approximate.** Qdrant keeps no average-document-length statistic, so a fixed 256-token average stands in for it.
- **Daily counters, not observability.** Request-id correlation and per-day answer metrics on `/stats` exist; traces, alerting and error reporting do not.
- **The MCP server is for token holders.** It calls the token-guarded search endpoint, so it works against your own deployment or a local stack, runs locally over stdio, and searches only repositories already mapped in the web app.
- **Public repositories only.** OAuth requests `read:user` and nothing more, deliberately.
- **Indexing has no queue or retry.** It runs after the ingestion response and reports real progress, and a half-built index is never searched — but a failed run waits for the next visit to try again.
- **The vector store is external and has its own lifecycle.** Render has no managed vector database, so Qdrant Cloud sits outside the blueprint and outside every CI gate; only the daily production probe (`.github/workflows/probe.yml`) checks that the cluster still answers. Losing it is survivable and therefore quiet: retrieval degrades to whole-repository context and answers keep coming, reported per request as `usage.retrieval = {used: false, reason: 'unavailable'}`.

Not implemented, and not claimed: reranking (measured: a cross-encoder lowered recall@5 and added 2.3 s) · agents or multi-agent workflows · knowledge graphs · PR review · code generation · multi-repository search.

---

## Built here vs inherited

CodeAtlas began as a fork of an open-source project. **Inherited:** the Next.js workspace shell, the three-pane layout idea, `gitingest`-based ingestion and the original Gemini call. **Built here:** the entire retrieval service (AST chunking, BM25 + dense hybrid search, incremental indexing), both evaluation harnesses and the real-repository benchmark, auth and tiered quotas, conversation persistence, the caching layers, the error-code envelope, request correlation, metrics, the production probe, the design system and every test.

---

## Contributing

Issues and pull requests are welcome. Keep changes scoped, follow the surrounding style, and check that the gates pass before opening a PR:

```bash
cd frontend && pnpm typecheck && pnpm lint && pnpm test && pnpm build
cd backend  && python -m pytest -q
```

The limitations above are deliberate and documented rather than hidden — if you are changing one of them, say so in the PR description.

## License

MIT.

## Built with

[Next.js](https://nextjs.org/) · [shadcn/ui](https://ui.shadcn.com/) · [tree-sitter](https://tree-sitter.github.io/tree-sitter/) · [Qdrant](https://qdrant.tech/) · [Drizzle ORM](https://orm.drizzle.team/) · [gitingest](https://github.com/cyclotruc/gitingest) · [Google Gemini](https://deepmind.google/technologies/gemini/)
