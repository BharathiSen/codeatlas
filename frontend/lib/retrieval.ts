import { logger } from '@/lib/logger';
import { estimateTokens } from '@/lib/prompt-generator';

/**
 * Client for the retrieval service.
 *
 * The service itself lives in the Python backend, where tree-sitter and the
 * Qdrant client are first-class. This module is the only thing in the web app
 * that knows retrieval exists — everything above it receives assembled context
 * and cannot tell whether it came from a vector search or the whole repository.
 *
 * Every function degrades: if the backend is unreachable, unindexed, or slow,
 * the caller falls back to the whole-repository path. Retrieval makes
 * answers better; it must never be the reason there is no answer.
 */

const API_URL = process.env.GITINGEST_API_URL || 'http://localhost:8000';

/** Shared secret for the ingestion service. Unset in local development. */
const SERVICE_TOKEN = process.env.INGEST_SERVICE_TOKEN || '';

/** Retrieval is an optimisation — do not let it hold up a request. */
const SEARCH_TIMEOUT_MS = Number(process.env.RETRIEVAL_TIMEOUT_MS ?? 20_000);
/** Covers a sleeping backend's cold start; the index itself is built after it answers. */
const INDEX_TIMEOUT_MS = 120_000;

/** How many chunks to request. Trimmed further by the token budget. */
const DEFAULT_LIMIT = Number(process.env.RETRIEVAL_CHUNK_LIMIT ?? 14);

export interface RetrievedChunk {
  path: string;
  symbol: string | null;
  language: string;
  kind: string;
  start_line: number;
  end_line: number;
  text: string;
  score: number;
}

/**
 * Why an answer fell back to whole-repository context.
 *
 * `unavailable` means the retrieval service could not be reached or errored —
 * an infrastructure problem. `no_matches` means it answered normally and had
 * nothing to return, which is what an un-indexed repository looks like. Both
 * degrade identically, and that is deliberate; but they call for completely
 * different responses from whoever is reading the logs, and until now they were
 * indistinguishable.
 */
export type RetrievalFallbackReason = 'unavailable' | 'no_matches';

/**
 * Every reason `usage.retrieval` can carry on an answer.
 *
 * The two above come from `retrieve()` and mean it was *asked* and could not
 * help. The two below mean it was never asked at all, and they exist because
 * omitting them was itself a reporting fault (D-48): the answering route
 * defaulted an unset reason to `unavailable`, so a question that never reached
 * retrieval was indistinguishable from a dead vector store — the exact
 * ambiguity D-44 introduced this field to remove.
 *
 * - `file_scoped` — deliberate. The question is about one open file, so a
 *   repository-wide search is the wrong tool, not a failed one.
 * - `not_attempted` — there was no repository context to search against,
 *   normally because ingestion did not populate the cache. An infrastructure
 *   signal, but a different one from `unavailable`.
 */
export type RetrievalReportedReason =
  | RetrievalFallbackReason
  | 'file_scoped'
  | 'not_attempted';

/**
 * An excerpt an answer was grounded in, as the visitor sees it: where it is,
 * not its text. Sent with the answer so the excerpts can be opened.
 */
export interface RetrievalSource {
  path: string;
  symbol: string | null;
  startLine: number;
  endLine: number;
}

export function toSources(chunks: RetrievedChunk[]): RetrievalSource[] {
  return chunks.map(({ path, symbol, start_line, end_line }) => ({
    path,
    symbol,
    startLine: start_line,
    endLine: end_line,
  }));
}

export interface RetrievalResult {
  chunks: RetrievedChunk[];
  /** False when retrieval was unavailable and the caller should fall back. */
  available: boolean;
  /** Set only when `available` is false. */
  reason?: RetrievalFallbackReason;
}

async function post<T>(path: string, body: unknown, timeoutMs: number): Promise<T | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`${API_URL}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(SERVICE_TOKEN ? { 'X-Service-Token': SERVICE_TOKEN } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!response.ok) {
      logger.warn(`Retrieval ${path} returned ${response.status}`, { prefix: 'Retrieval' });
      return null;
    }

    return (await response.json()) as T;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    logger.warn(`Retrieval ${path} unavailable: ${message}`, { prefix: 'Retrieval' });
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Ask the service to index a repository. It fetches the code from GitHub itself
 * and indexes in the background — the content is never sent, because Render's
 * firewall blocks request bodies full of shell commands (D-75). Incremental, and
 * skipped when a run is in progress or recent, so safe to call on every map.
 */
export async function indexRepository(username: string, repo: string): Promise<boolean> {
  const result = await post<{ success: boolean; data: { scheduled: boolean } }>(
    '/index/',
    { repo: `${username}/${repo}` },
    INDEX_TIMEOUT_MS
  );

  if (result?.success) {
    logger.info(
      `Index ${result.data.scheduled ? 'requested' : 'already current or in progress'} for ${username}/${repo}`,
      { prefix: 'Retrieval' }
    );
    return result.data.scheduled;
  }
  return false;
}

/** Hybrid search over an indexed repository. */
export async function retrieve(
  username: string,
  repo: string,
  query: string,
  limit: number = DEFAULT_LIMIT
): Promise<RetrievalResult> {
  const result = await post<{ success: boolean; data: { chunks: RetrievedChunk[] } }>(
    '/search/',
    { repo: `${username}/${repo}`, query, limit },
    SEARCH_TIMEOUT_MS
  );

  // Same degradation as before — only the reason is new, so the caller can tell
  // "the service is down" from "this repository is not indexed".
  if (!result?.success) {
    return { chunks: [], available: false, reason: 'unavailable' };
  }

  if (!result.data?.chunks?.length) {
    return { chunks: [], available: false, reason: 'no_matches' };
  }

  return { chunks: result.data.chunks, available: true };
}

/**
 * Assemble retrieved chunks into prompt context, newest-relevance first, stopping
 * at the token budget.
 *
 * Chunks arrive ranked, so truncation drops the least relevant rather than an
 * arbitrary tail of the repository — the central improvement over stuffing.
 * Each chunk keeps its path and line range so the model can cite precisely.
 */
export function buildRetrievedContext(
  chunks: RetrievedChunk[],
  budgetTokens: number
): { context: string; used: number; omitted: number } {
  const parts: string[] = [];
  let spent = 0;
  let used = 0;

  for (const chunk of chunks) {
    const header =
      `--- ${chunk.path}` +
      (chunk.symbol ? ` :: ${chunk.symbol}` : '') +
      ` (lines ${chunk.start_line}-${chunk.end_line}) ---`;
    const block = `${header}\n${chunk.text}\n`;
    const cost = estimateTokens(block);

    if (spent + cost > budgetTokens) break;

    parts.push(block);
    spent += cost;
    used += 1;
  }

  return { context: parts.join('\n'), used, omitted: chunks.length - used };
}
