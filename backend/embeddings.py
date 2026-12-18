"""Embedding pipeline with swappable providers.

Two providers behind one interface:

- **gemini** — hosted, 768-dim (Matryoshka-truncated from 3072). Better quality;
  the free tier embeds 100 texts a minute, so indexing is paced to fit (D-76) and a
  large repository takes minutes — pallets/click about twenty.
- **local** — `fastembed` running `bge-small-en-v1.5` on CPU via ONNX, 384-dim.
  No quota, no per-token cost, no network. This is what makes indexing a large
  repository possible without a billing account.

`EMBEDDING_PROVIDER` selects between them. Dimensions are a property of the
provider, never a free-floating setting: a collection built at one width cannot
be searched at another, so letting them drift silently is the worst failure mode
in this file.
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
from collections import deque

import httpx

logger = logging.getLogger(__name__)

PROVIDER = os.environ.get("EMBEDDING_PROVIDER", "gemini").strip().lower()

# --- Gemini -----------------------------------------------------------------

GEMINI_MODEL = os.environ.get("EMBEDDING_MODEL", "gemini-embedding-001")
GEMINI_DIMENSIONS = int(os.environ.get("EMBEDDING_DIMENSIONS", "768"))

_BATCH_SIZE = int(os.environ.get("EMBEDDING_BATCH_SIZE", "8"))
_TIMEOUT_SECONDS = 120

# Gemini's free tier embeds 100 texts a minute per project, each text in a batch
# counting once (measured: a 100-text batch, then 429 on the next, D-76). Indexing
# may use INDEX_SHARE of that; the rest is kept for search queries, so a visitor's
# question still finds its excerpts while a large repository indexes.
_TEXTS_PER_MINUTE = int(os.environ.get("EMBEDDING_TEXTS_PER_MINUTE", "100"))
_INDEX_SHARE = float(os.environ.get("EMBEDDING_INDEX_SHARE", "0.8"))
_WINDOW_SECONDS = 60.0

# And 1,000 texts a day per project (measured: `EmbedContentRequestsPerDay…`,
# D-78). Indexing stops at its share and resumes on a later map, so questions
# keep the rest: once the day is spent, every search fails until it resets.
# Google's day ends at midnight Pacific; UTC-8 is used, an hour off in summer.
_TEXTS_PER_DAY = int(os.environ.get("EMBEDDING_TEXTS_PER_DAY", "1000"))
_DAY_OFFSET_SECONDS = -8 * 3600

# A 429 despite the pacing (another caller on the same key) clears within a
# window. Indexing waits it out: failing would leave the repository unindexed.
_MAX_RETRIES = 5
# A query is on a visitor's clock; past this, search falls back instead.
_QUERY_MAX_WAIT_SECONDS = 5.0

_BASE = "https://generativelanguage.googleapis.com/v1beta/models"

# --- Local ------------------------------------------------------------------

LOCAL_MODEL = os.environ.get("LOCAL_EMBEDDING_MODEL", "BAAI/bge-small-en-v1.5")
_LOCAL_DIMENSIONS = {
    "BAAI/bge-small-en-v1.5": 384,
    "BAAI/bge-base-en-v1.5": 768,
    "sentence-transformers/all-MiniLM-L6-v2": 384,
}

_local_model = None


class EmbeddingError(RuntimeError):
    pass


class EmbeddingQuotaExhausted(EmbeddingError):
    """The day's embedding budget is spent; retrying today will not help."""


class _MinuteBudget:
    """Texts sent in the last minute, shared by indexing and queries.

    No lock: the check and the record run without an await between them, so on
    one event loop they cannot interleave.
    """

    def __init__(self) -> None:
        self._sent: deque[tuple[float, int]] = deque()
        self._day = ""
        self._day_used = 0

    def _today(self) -> str:
        return time.strftime("%Y-%m-%d", time.gmtime(time.time() + _DAY_OFFSET_SECONDS))

    def reserve_day(self, count: int, ceiling: int) -> None:
        """Count `count` texts against today, or refuse when that passes `ceiling`."""
        today = self._today()
        if today != self._day:
            self._day, self._day_used = today, 0
        if self._day_used + count > ceiling:
            raise EmbeddingQuotaExhausted("daily embedding budget spent")
        self._day_used += count

    def spend_day(self) -> None:
        """Record the provider's daily refusal: nothing more goes out today."""
        self._day, self._day_used = self._today(), _TEXTS_PER_DAY

    def _used(self, now: float) -> int:
        while self._sent and now - self._sent[0][0] >= _WINDOW_SECONDS:
            self._sent.popleft()
        return sum(count for _, count in self._sent)

    async def acquire(self, count: int, ceiling: int, max_wait: float | None = None) -> None:
        waited = 0.0
        while True:
            now = time.monotonic()
            if self._used(now) + count <= ceiling or not self._sent:
                self._sent.append((now, count))
                return
            delay = max(0.5, self._sent[0][0] + _WINDOW_SECONDS - now)
            if max_wait is not None and waited + delay > max_wait:
                raise EmbeddingError("embedding budget exhausted for this minute")
            await asyncio.sleep(delay)
            waited += delay

    def fill(self) -> None:
        """Record a provider refusal: treat the window as spent."""
        self._sent.append((time.monotonic(), _TEXTS_PER_MINUTE))


_budget = _MinuteBudget()


def _api_key() -> str:
    """Read at call time: the key may be loaded after this module is imported."""
    return os.environ.get("GEMINI_API_KEY", "")


def embedding_dimensions() -> int:
    """Vector width for the active provider. The collection is built at this size."""
    if PROVIDER == "local":
        return _LOCAL_DIMENSIONS.get(LOCAL_MODEL, 384)
    return GEMINI_DIMENSIONS


# Backwards-compatible constant. Prefer `embedding_dimensions()`.
EMBEDDING_DIMENSIONS = embedding_dimensions()


# --- Local provider ---------------------------------------------------------

def _get_local_model():
    """Load the ONNX model once. First call downloads it (~130 MB), then caches."""
    global _local_model
    if _local_model is None:
        try:
            from fastembed import TextEmbedding
        except ImportError as exc:  # pragma: no cover
            raise EmbeddingError(
                "EMBEDDING_PROVIDER=local requires fastembed — pip install fastembed"
            ) from exc

        logger.info("Loading local embedding model %s (first run downloads it)", LOCAL_MODEL)
        _local_model = TextEmbedding(LOCAL_MODEL)
    return _local_model


def _embed_local_sync(texts: list[str]) -> list[list[float]]:
    model = _get_local_model()
    return [vector.tolist() for vector in model.embed(texts)]


async def _embed_local(texts: list[str]) -> list[list[float]]:
    """Run CPU-bound embedding off the event loop so the service stays responsive."""
    return await asyncio.to_thread(_embed_local_sync, texts)


# --- Gemini provider --------------------------------------------------------

async def _embed_batch(client: httpx.AsyncClient, texts: list[str], task_type: str) -> list[list[float]]:
    """Embed up to `_BATCH_SIZE` texts in one request, within the per-minute budget."""
    is_query = task_type == "RETRIEVAL_QUERY"
    ceiling = _TEXTS_PER_MINUTE if is_query else max(1, int(_TEXTS_PER_MINUTE * _INDEX_SHARE))
    day_ceiling = _TEXTS_PER_DAY if is_query else int(_TEXTS_PER_DAY * _INDEX_SHARE)
    attempts = 2 if is_query else _MAX_RETRIES
    last_error = ""
    _budget.reserve_day(len(texts), day_ceiling)  # once: a retried batch is still one batch

    for attempt in range(attempts):
        await _budget.acquire(len(texts), ceiling, _QUERY_MAX_WAIT_SECONDS if is_query else None)
        response = await client.post(
            f"{_BASE}/{GEMINI_MODEL}:batchEmbedContents",
            params={"key": _api_key()},
            json={
                "requests": [
                    {
                        "model": f"models/{GEMINI_MODEL}",
                        "content": {"parts": [{"text": text[:36_000]}]},
                        "taskType": task_type,
                        "outputDimensionality": GEMINI_DIMENSIONS,
                    }
                    for text in texts
                ]
            },
        )

        if response.status_code == 200:
            embeddings = response.json().get("embeddings") or []
            vectors = [item.get("values") for item in embeddings]
            if len(vectors) != len(texts) or not all(vectors):
                raise EmbeddingError("response did not contain one embedding per text")
            return vectors

        last_error = f"{response.status_code}: {response.text[:160]}"

        # Retry rate limits and transient server errors; fail fast on the rest,
        # since a 400 will not become a 200 no matter how long we wait.
        if response.status_code not in (429, 500, 502, 503, 504):
            raise EmbeddingError(last_error)
        if response.status_code == 429 and "PerDay" in response.text:
            _budget.spend_day()
            raise EmbeddingQuotaExhausted(last_error)
        if response.status_code == 429:
            _budget.fill()
        logger.warning("Embedding %s — retrying (attempt %d/%d)",
                       response.status_code, attempt + 1, attempts)
        if response.status_code != 429:
            await asyncio.sleep(2.0 * (2 ** attempt))

    raise EmbeddingError(f"exhausted retries — {last_error}")


async def _embed_gemini(texts: list[str], task_type: str) -> list[list[float]]:
    if not _api_key():
        raise EmbeddingError("GEMINI_API_KEY is not configured")

    vectors: list[list[float]] = []

    async with httpx.AsyncClient(timeout=_TIMEOUT_SECONDS) as client:
        for start in range(0, len(texts), _BATCH_SIZE):
            vectors.extend(await _embed_batch(client, texts[start:start + _BATCH_SIZE], task_type))
            logger.info("Embedded %d/%d chunks", len(vectors), len(texts))

    return vectors


# --- Public interface -------------------------------------------------------

async def embed_texts(texts: list[str], *, task_type: str = "RETRIEVAL_DOCUMENT") -> list[list[float]]:
    """Embed many texts, preserving input order.

    `task_type` applies to Gemini only: it embeds documents and queries into the
    same space but optimises them differently, so indexing must use
    RETRIEVAL_DOCUMENT and search RETRIEVAL_QUERY. bge encodes both symmetrically
    and ignores the distinction.
    """
    if not texts:
        return []

    if PROVIDER == "local":
        return await _embed_local(texts)

    return await _embed_gemini(texts, task_type)


async def embed_query(query: str) -> list[float]:
    """Embed a search query."""
    vectors = await embed_texts([query], task_type="RETRIEVAL_QUERY")
    return vectors[0]
