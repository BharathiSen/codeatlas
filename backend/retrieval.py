"""Retrieval service: Qdrant-backed indexing and hybrid search.

The service is a single class with a narrow surface — `index_repository`,
`search`, `status` — so the answering side never learns that Qdrant exists.
Swapping the vector store means reimplementing this file and nothing else.

Retrieval is hybrid. Dense vectors find code that *means* the right thing;
BM25 over code-aware tokens finds code that *says* it. Identifier lookup is
exact-match heavy — searching `validateSession` should return the function called
`validateSession`, which dense-only retrieval is unreliable at. The two rankings
are fused with Reciprocal Rank Fusion, which needs no score normalisation and no
tuning constants beyond `k`.
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
from collections import Counter
from dataclasses import dataclass
from typing import Literal

# `qdrant_client` is imported inside the methods that use it, not here. It is the
# single most expensive import in this service — ~6.4s of the ~8.5s uvicorn spent
# before binding its port — and main.py pulls this module in at startup.
# Deferring it opens the port promptly, so a cold Render Free instance stops
# answering 502 while it wakes. sys.modules caches it, so only the first call
# pays. See D-41.

from chunking import Chunk, chunk_repository, chunk_texts
from embeddings import embed_query, embed_texts, embedding_dimensions

logger = logging.getLogger(__name__)

QDRANT_URL = os.environ.get("QDRANT_URL", "http://localhost:6333")
# `_v2` carries the BM25 sparse vector. A collection created before it has no
# room for one, so the default name moved rather than mutating stored data.
COLLECTION = os.environ.get("QDRANT_COLLECTION", "codeatlas_chunks_v2")

# Managed Qdrant requires an API key; a local container does not. Empty means
# "no credential", which is correct for `docker run qdrant/qdrant` and wrong for
# every hosted cluster — without it the client is rejected with a bare
# `403 Forbidden` that reads like a networking problem rather than an auth one.
QDRANT_API_KEY = os.environ.get("QDRANT_API_KEY", "").strip()

# RRF constant. 60 is the value from the original paper and is not sensitive.
_RRF_K = 60

SearchMode = Literal["hybrid", "dense", "keyword"]

# Chunks one file may place ahead of every other file's in a result list.
_MAX_PER_FILE = 2

# ------------------------------------------------------------------- lexical
#
# The keyword arm used to be a `MatchText` payload filter. A filter is not a
# ranker: its hits came back in point-id order, so RRF fused arbitrary ranks, and
# a natural-language question matched almost nothing because every word had to
# be present. Measured on the real-repository benchmark, it *lowered* recall@1
# from 73% (dense alone) to 64% (D-53). BM25 ranks instead: each chunk stores a
# sparse vector of term frequencies, and Qdrant multiplies in IDF at query time
# (`Modifier.IDF`), so a rare identifier outweighs `self` or `function`.

SPARSE_VECTOR = "bm25"

# Standard BM25 constants. Length normalisation needs an average document length;
# Qdrant keeps no such statistic, so a fixed one is used, as fastembed's BM25 does.
_BM25_K1 = 1.2
_BM25_B = 0.75
_BM25_AVG_TOKENS = 256

_IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
_WORD_PART = re.compile(r"[A-Z]+(?=[A-Z][a-z])|[A-Z]?[a-z]+|[A-Z]+|[0-9]+")
_STOPWORDS = frozenset(
    "an and are as at be by do does for from how in is it of on or the this to "
    "what when where which who why with".split()
)


def lexical_tokens(text: str) -> list[str]:
    """Code-aware terms: `sendFile` and `send_file` both yield `send` and `file`.

    A compound identifier also contributes itself whole, so an exact symbol query
    matches its definition on one rare term rather than on two common ones.
    """
    tokens: list[str] = []
    for identifier in _IDENTIFIER.findall(text):
        parts = [part.lower() for part in _WORD_PART.findall(identifier)]
        if len(parts) > 1:
            tokens.append(identifier.strip("_").lower())
        tokens.extend(parts)
    return [token for token in tokens if len(token) > 1 and token not in _STOPWORDS]


def _term_index(token: str) -> int:
    """A stable 32-bit index per term; Python's own `hash` changes every process."""
    return int.from_bytes(hashlib.blake2b(token.encode("utf-8"), digest_size=4).digest(), "big")


def sparse_document(text: str) -> tuple[list[int], list[float]]:
    """BM25 term weights for a stored chunk, without the IDF Qdrant applies."""
    tokens = lexical_tokens(text)
    norm = _BM25_K1 * (1 - _BM25_B + _BM25_B * len(tokens) / _BM25_AVG_TOKENS)
    weights: dict[int, float] = {}
    for token, tf in Counter(tokens).items():
        index = _term_index(token)
        weights[index] = weights.get(index, 0.0) + tf * (_BM25_K1 + 1) / (tf + norm)
    return list(weights), list(weights.values())


def sparse_query(text: str) -> tuple[list[int], list[float]]:
    """Each distinct query term once; IDF supplies the weighting."""
    indices = sorted({_term_index(token) for token in lexical_tokens(text)})
    return indices, [1.0] * len(indices)

# Chunks held in flight while indexing. Deliberately a multiple of the embedding
# batch size rather than a new setting, so `embed_texts` still paces itself
# between its own sub-batches exactly as before — this bounds memory without
# touching rate-limit behaviour.
_INDEX_BATCH_CHUNKS = int(os.environ.get("EMBEDDING_BATCH_SIZE", "8")) * 8


@dataclass
class RetrievedChunk:
    path: str
    symbol: str | None
    language: str
    kind: str
    start_line: int
    end_line: int
    text: str
    score: float

    def to_dict(self) -> dict:
        return {
            "path": self.path,
            "symbol": self.symbol,
            "language": self.language,
            "kind": self.kind,
            "start_line": self.start_line,
            "end_line": self.end_line,
            "text": self.text,
            "score": round(self.score, 6),
        }


class RetrievalService:
    """Owns the vector store. Nothing above this layer references Qdrant."""

    def __init__(self, url: str = QDRANT_URL, collection: str = COLLECTION) -> None:
        from qdrant_client import AsyncQdrantClient

        # `api_key=None` rather than "" — the client sends no auth header at all
        # when unset, which is what an unauthenticated local Qdrant expects.
        # `:memory:` is qdrant-client's in-process store: the eval harness runs
        # with no server at all, so a measurement never waits on Docker.
        if url == ":memory:":
            self._client = AsyncQdrantClient(location=":memory:")
        else:
            self._client = AsyncQdrantClient(url=url, api_key=QDRANT_API_KEY or None)
        self._collection = collection
        self._ready = False
        self._sparse = False  # set by ensure_collection: does the collection hold BM25?
        # Repositories being indexed right now -> chunks embedded / to embed. In
        # process memory, which is correct for the single uvicorn worker this
        # service runs; more workers would need it in Redis.
        self._indexing: dict[str, dict[str, int]] = {}
        # Repositories whose last run stopped partway — the free embedding quota
        # ran out, say. Their stored points are a fraction of the code, so search
        # and status treat them as unindexed until a run completes (D-78). Lost on
        # restart, like `_indexing`; the next map starts a run that sets it again.
        self._incomplete: set[str] = set()

    async def ensure_collection(self) -> None:
        """Create the collection and its payload indexes once."""
        from qdrant_client import models

        if self._ready:
            return

        existing = await self._client.get_collections()
        names = {c.name for c in existing.collections}

        dimensions = embedding_dimensions()

        if self._collection not in names:
            await self._client.create_collection(
                collection_name=self._collection,
                vectors_config=models.VectorParams(
                    size=dimensions,
                    distance=models.Distance.COSINE,
                ),
                sparse_vectors_config={
                    SPARSE_VECTOR: models.SparseVectorParams(modifier=models.Modifier.IDF),
                },
            )
            logger.info("Created collection %s at %d dimensions", self._collection, dimensions)
            self._sparse = True
        else:
            # Switching embedding provider changes the vector width. Searching a
            # collection built at another width fails deep inside Qdrant with an
            # opaque error, so surface it here with the actual fix.
            info = await self._client.get_collection(self._collection)
            existing_size = info.config.params.vectors.size
            if existing_size != dimensions:
                raise RuntimeError(
                    f"Collection '{self._collection}' stores {existing_size}-dimensional vectors "
                    f"but the active embedding provider produces {dimensions}. "
                    f"Delete the collection and re-index, or set QDRANT_COLLECTION to a new name."
                )
            # A collection from before BM25 cannot take a sparse vector. It still
            # serves, dense-only — which measured better than the filter it had.
            self._sparse = SPARSE_VECTOR in (info.config.params.sparse_vectors or {})
            if not self._sparse:
                logger.warning(
                    "Collection %s has no %s vector; searching dense-only. Set "
                    "QDRANT_COLLECTION to a new name to re-index with BM25.",
                    self._collection, SPARSE_VECTOR,
                )

        # `repo` and `file_sha` drive filtering and invalidation.
        for field, schema in (
            ("repo", models.PayloadSchemaType.KEYWORD),
            ("path", models.PayloadSchemaType.KEYWORD),
            ("file_sha", models.PayloadSchemaType.KEYWORD),
        ):
            try:
                await self._client.create_payload_index(
                    collection_name=self._collection, field_name=field, field_schema=schema
                )
            except Exception:
                pass  # already exists

        self._ready = True

    # ---------------------------------------------------------------- indexing

    async def _indexed_shas(self, repo: str) -> dict[str, str]:
        """Map of path -> file_sha already stored for this repository."""
        from qdrant_client import models

        shas: dict[str, str] = {}
        offset = None

        while True:
            points, offset = await self._client.scroll(
                collection_name=self._collection,
                scroll_filter=models.Filter(
                    must=[models.FieldCondition(key="repo", match=models.MatchValue(value=repo))]
                ),
                limit=1_000,
                offset=offset,
                with_payload=["path", "file_sha"],
                with_vectors=False,
            )
            for point in points:
                payload = point.payload or {}
                if payload.get("path"):
                    shas[payload["path"]] = payload.get("file_sha", "")
            if offset is None:
                break

        return shas

    async def index_repository(self, repo: str, content: str, *, force: bool = False) -> dict:
        """Chunk, embed and store a repository.

        Incremental by construction: a file whose SHA already matches what is
        stored is skipped entirely — not re-chunked, not re-embedded. Embedding
        is the dominant cost, so this is the difference between a re-index that
        costs nothing and one that costs the whole repository.
        """
        from qdrant_client import models

        await self.ensure_collection()

        chunks = chunk_repository(content)
        if not chunks:
            return {"indexed": 0, "skipped": 0, "deleted": 0, "chunks": 0}

        existing = {} if force else await self._indexed_shas(repo)

        by_path: dict[str, list[Chunk]] = {}
        for chunk in chunks:
            by_path.setdefault(chunk.path, []).append(chunk)

        changed: list[Chunk] = []
        skipped_files = 0
        for path, file_chunks in by_path.items():
            current_sha = file_chunks[0].file_sha
            if existing.get(path) == current_sha:
                skipped_files += 1
                continue
            changed.extend(file_chunks)

        # Drop stale points for files that changed or disappeared.
        stale_paths = [p for p in by_path if existing.get(p) not in (None, by_path[p][0].file_sha)]
        gone = [p for p in existing if p not in by_path]
        to_delete = stale_paths + gone

        # While this runs the stored index is partial: stale files are gone and
        # changed ones only partly re-embedded. Searches and status read this marker
        # (see `search` and `status`) instead of trusting a non-zero count.
        progress = {"done": 0, "total": len(changed)}
        self._indexing[repo] = progress
        completed = False
        try:
            if to_delete:
                await self._client.delete(
                    collection_name=self._collection,
                    points_selector=models.FilterSelector(
                        filter=models.Filter(
                            must=[models.FieldCondition(key="repo", match=models.MatchValue(value=repo))],
                            should=[
                                models.FieldCondition(key="path", match=models.MatchValue(value=p))
                                for p in to_delete
                            ],
                        )
                    ),
                )

            if not changed:
                completed = True
                logger.info("%s unchanged — %d files skipped", repo, skipped_files)
                return {
                    "indexed": 0,
                    "skipped": skipped_files,
                    "deleted": len(to_delete),
                    "chunks": len(chunks),
                }

            # Bounded pipeline: embed and upsert one slice at a time, releasing each
            # slice before starting the next. The previous shape built the complete
            # texts, vectors and points lists and held all three alive at once, on top
            # of the repository string still in scope — four representations of the
            # same content, which is what exhausts a 512 MB instance (D-41).
            for start in range(0, len(changed), _INDEX_BATCH_CHUNKS):
                batch = changed[start:start + _INDEX_BATCH_CHUNKS]

                texts = chunk_texts(batch)
                vectors = await embed_texts(texts)
                if self._sparse:
                    # Both representations are built from the same text, so the path
                    # and symbol are searchable by meaning and by name alike.
                    vectors = [
                        {"": vector, SPARSE_VECTOR: models.SparseVector(indices=indices, values=values)}
                        for vector, (indices, values) in zip(vectors, map(sparse_document, texts))
                    ]
                del texts

                await self._client.upsert(
                    collection_name=self._collection,
                    points=[
                        models.PointStruct(
                            id=int(chunk.id),
                            vector=vector,
                            payload={**chunk.to_payload(), "repo": repo},
                        )
                        for chunk, vector in zip(batch, vectors)
                    ],
                )
                progress["done"] += len(batch)
                del vectors, batch
            completed = True
        finally:
            if completed:
                self._incomplete.discard(repo)
            else:
                self._incomplete.add(repo)
            # Only our own marker: a concurrent re-index of the same repository
            # installs its own and must not be cleared by this one finishing.
            if self._indexing.get(repo) is progress:
                del self._indexing[repo]

        logger.info(
            "Indexed %s — %d chunks embedded, %d files skipped, %d stale removed",
            repo, len(changed), skipped_files, len(to_delete),
        )
        return {
            "indexed": len(changed),
            "skipped": skipped_files,
            "deleted": len(to_delete),
            "chunks": len(chunks),
        }

    # --------------------------------------------------------------- retrieval

    async def search(
        self, repo: str, query: str, *, limit: int = 12, mode: SearchMode = "hybrid"
    ) -> list[RetrievedChunk]:
        """Hybrid search: dense + BM25, fused with RRF.

        `mode` switches an arm off. Production always runs both; the eval harness
        uses the single-arm modes to measure what each one contributes (an
        ablation), which is the only way to know whether fusion earns its keep.

        A repository mid-index returns nothing. A partial index answers
        confidently from whichever files happened to be embedded first; no
        result sends the caller to its whole-repository fallback instead.
        """
        from qdrant_client import models

        if repo in self._indexing or repo in self._incomplete:
            logger.info("Search %s — index incomplete, deferring to fallback", repo)
            return []

        await self.ensure_collection()

        repo_filter = models.Filter(
            must=[models.FieldCondition(key="repo", match=models.MatchValue(value=repo))]
        )

        dense_hits = []
        if mode != "keyword":
            try:
                vector = await embed_query(query)
                dense = await self._client.query_points(
                    collection_name=self._collection,
                    query=vector,
                    query_filter=repo_filter,
                    limit=limit * 2,
                    with_payload=True,
                )
                dense_hits = list(dense.points)
            except Exception as exc:
                logger.warning("Dense search failed, continuing keyword-only: %s", exc)

        keyword_hits = []
        indices, values = sparse_query(query)
        if mode != "dense" and self._sparse and indices:
            try:
                lexical = await self._client.query_points(
                    collection_name=self._collection,
                    query=models.SparseVector(indices=indices, values=values),
                    using=SPARSE_VECTOR,
                    query_filter=repo_filter,
                    limit=limit * 2,
                    with_payload=True,
                )
                keyword_hits = list(lexical.points)
            except Exception as exc:
                logger.warning("Keyword search failed, continuing dense-only: %s", exc)

        # Reciprocal Rank Fusion — no score normalisation needed, which matters
        # because cosine similarity and BM25 scores are not comparable.
        scores: dict[int, float] = {}
        payloads: dict[int, dict] = {}

        for rank, hit in enumerate(dense_hits):
            scores[hit.id] = scores.get(hit.id, 0.0) + 1.0 / (_RRF_K + rank + 1)
            payloads[hit.id] = hit.payload or {}

        for rank, hit in enumerate(keyword_hits):
            scores[hit.id] = scores.get(hit.id, 0.0) + 1.0 / (_RRF_K + rank + 1)
            payloads.setdefault(hit.id, hit.payload or {})

        # One file must not fill the context: past `_MAX_PER_FILE` chunks, a file's
        # further chunks queue behind every other file's. A test file that
        # exercises a feature from ten angles otherwise outranks the one chunk that
        # implements it.
        ranked = sorted(scores.items(), key=lambda kv: kv[1], reverse=True)
        per_file: Counter[str] = Counter()
        leading, overflow = [], []
        for pid, score in ranked:
            path = payloads[pid].get("path", "")
            (leading if per_file[path] < _MAX_PER_FILE else overflow).append((pid, score))
            per_file[path] += 1
        ordered = (leading + overflow)[:limit]

        # Which arm actually contributed is otherwise invisible: silencing httpx
        # (D-36) removed the request log that used to reveal it, and a fused score
        # cannot be attributed after the fact. `overlap` is the count of chunks
        # both arms found — when keyword returns 0, RRF is arithmetically just the
        # dense ranking, which is what a collection without BM25 always does and
        # is worth being able to see rather than infer.
        dense_ids = {hit.id for hit in dense_hits}
        keyword_ids = {hit.id for hit in keyword_hits}
        logger.info(
            "Search %s — dense=%d keyword=%d overlap=%d fused=%d returned=%d",
            repo,
            len(dense_ids),
            len(keyword_ids),
            len(dense_ids & keyword_ids),
            len(scores),
            len(ordered),
        )

        return [
            RetrievedChunk(
                path=payloads[pid].get("path", ""),
                symbol=payloads[pid].get("symbol"),
                language=payloads[pid].get("language", ""),
                kind=payloads[pid].get("kind", ""),
                start_line=payloads[pid].get("start_line", 0),
                end_line=payloads[pid].get("end_line", 0),
                text=payloads[pid].get("text", ""),
                score=score,
            )
            for pid, score in ordered
        ]

    async def status(self, repo: str) -> dict:
        from qdrant_client import models

        await self.ensure_collection()
        count = await self._client.count(
            collection_name=self._collection,
            count_filter=models.Filter(
                must=[models.FieldCondition(key="repo", match=models.MatchValue(value=repo))]
            ),
            exact=True,
        )
        # `indexed` means complete. A count alone turned true after the first batch,
        # which let a visitor start asking questions of a fraction of the code.
        progress = self._indexing.get(repo)
        status = {"repo": repo, "chunks": count.count, "indexed": count.count > 0 and progress is None and repo not in self._incomplete}
        if progress is not None:
            status["progress"] = dict(progress)
        return status


_service: RetrievalService | None = None


def get_service() -> RetrievalService:
    global _service
    if _service is None:
        _service = RetrievalService()
    return _service
