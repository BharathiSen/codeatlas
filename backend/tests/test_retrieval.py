"""Behaviour tests for retrieval: fusion ranking and incremental indexing.

Qdrant is faked. The point is to pin the *logic* that decides what gets
retrieved and what gets re-embedded — the two things that determine answer
quality and cost — without needing a running vector database.
"""

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import retrieval  # noqa: E402
from retrieval import RetrievalService  # noqa: E402


class FakeQdrant:
    """Records what it is asked to do so tests can assert on the decisions."""

    def __init__(self, existing: list[dict] | None = None):
        self.points = list(existing or [])
        self.upserted: list = []
        self.deleted: list = []
        self.dense_results: list = []
        self.keyword_results: list = []
        self.queried: list = []

    async def get_collections(self):
        return SimpleNamespace(collections=[SimpleNamespace(name="codeatlas_chunks_v2")])

    async def create_collection(self, **_):
        return None

    async def create_payload_index(self, **_):
        return None

    async def scroll(self, **_):
        points = [
            SimpleNamespace(id=i, payload=p) for i, p in enumerate(self.points)
        ]
        return points, None

    async def query_points(self, *, using=None, **_):
        # The BM25 arm queries the named sparse vector; the dense arm the default.
        self.queried.append(using)
        if using == retrieval.SPARSE_VECTOR:
            return SimpleNamespace(points=self.keyword_results)
        return SimpleNamespace(points=self.dense_results)

    async def upsert(self, *, points, **_):
        self.upserted.extend(points)

    async def delete(self, **kwargs):
        self.deleted.append(kwargs)

    async def count(self, **_):
        return SimpleNamespace(count=len(self.points))


def make_service(fake: FakeQdrant, *, sparse: bool = True) -> RetrievalService:
    service = RetrievalService.__new__(RetrievalService)
    service._client = fake
    service._collection = "codeatlas_chunks_v2"
    service._ready = True
    service._sparse = sparse
    service._indexing = {}
    service._incomplete = set()
    return service


REPO_BLOB = (
    "=" * 20 + "\nFILE: lib/session.py\n" + "=" * 20 + "\n"
    'def validate_session(token):\n'
    '    """Check a session token against the store and report whether it is live."""\n'
    "    return bool(token) and len(token) > 10\n"
)


@pytest.fixture(autouse=True)
def stub_embeddings(monkeypatch):
    """Embedding is a paid network call; tests must never make one."""
    async def fake_embed_texts(texts, **_):
        return [[0.1] * 8 for _ in texts]

    async def fake_embed_query(_query):
        return [0.1] * 8

    monkeypatch.setattr(retrieval, "embed_texts", fake_embed_texts)
    monkeypatch.setattr(retrieval, "embed_query", fake_embed_query)


class TestIncrementalIndexing:
    @pytest.mark.asyncio
    async def test_first_index_embeds_everything(self):
        fake = FakeQdrant()
        stats = await make_service(fake).index_repository("o/r", REPO_BLOB)

        assert stats["indexed"] > 0
        assert stats["skipped"] == 0
        assert fake.upserted, "chunks must reach the store"

    @pytest.mark.asyncio
    async def test_unchanged_content_embeds_nothing(self):
        """The cost-control guarantee: re-indexing an unchanged repo is free."""
        fake = FakeQdrant()
        service = make_service(fake)

        await service.index_repository("o/r", REPO_BLOB)
        indexed_payloads = [p.payload for p in fake.upserted]
        fake.points = indexed_payloads
        fake.upserted.clear()

        stats = await service.index_repository("o/r", REPO_BLOB)

        assert stats["indexed"] == 0
        assert stats["skipped"] >= 1
        assert fake.upserted == [], "nothing should be re-embedded"

    @pytest.mark.asyncio
    async def test_changed_file_is_reindexed(self):
        fake = FakeQdrant()
        service = make_service(fake)

        await service.index_repository("o/r", REPO_BLOB)
        fake.points = [p.payload for p in fake.upserted]
        fake.upserted.clear()

        changed = REPO_BLOB.replace("len(token) > 10", "len(token) > 32  # stricter")
        stats = await service.index_repository("o/r", changed)

        assert stats["indexed"] > 0, "a changed file must be re-embedded"

    @pytest.mark.asyncio
    async def test_force_reindexes_regardless_of_sha(self):
        fake = FakeQdrant()
        service = make_service(fake)

        await service.index_repository("o/r", REPO_BLOB)
        fake.points = [p.payload for p in fake.upserted]
        fake.upserted.clear()

        stats = await service.index_repository("o/r", REPO_BLOB, force=True)

        assert stats["indexed"] > 0
        assert stats["skipped"] == 0

    @pytest.mark.asyncio
    async def test_every_stored_point_is_tagged_with_its_repository(self):
        """Repo isolation — a search must never cross repositories."""
        fake = FakeQdrant()
        await make_service(fake).index_repository("o/r", REPO_BLOB)

        assert all(p.payload["repo"] == "o/r" for p in fake.upserted)


def hit(point_id: int, path: str, symbol: str):
    return SimpleNamespace(
        id=point_id,
        payload={
            "path": path, "symbol": symbol, "language": "python", "kind": "definition",
            "start_line": 1, "end_line": 5, "text": "body",
        },
    )


class TestHybridFusion:
    @pytest.mark.asyncio
    async def test_a_chunk_found_by_both_rankings_outranks_one_found_by_either(self):
        """The core hybrid property — agreement between the two beats a single top hit."""
        fake = FakeQdrant()
        fake.dense_results = [hit(1, "a.py", "alpha"), hit(2, "b.py", "beta")]
        fake.keyword_results = [hit(2, "b.py", "beta"), hit(3, "c.py", "gamma")]

        results = await make_service(fake).search("o/r", "beta")

        assert results[0].symbol == "beta"

    @pytest.mark.asyncio
    async def test_dense_only_results_still_rank(self):
        fake = FakeQdrant()
        fake.dense_results = [hit(1, "a.py", "alpha")]
        fake.keyword_results = []

        results = await make_service(fake).search("o/r", "anything")

        assert [r.symbol for r in results] == ["alpha"]

    @pytest.mark.asyncio
    async def test_keyword_only_results_still_rank(self):
        """Dense failure must degrade to keyword search, not to nothing."""
        fake = FakeQdrant()
        fake.dense_results = []
        fake.keyword_results = [hit(9, "z.py", "zeta")]

        results = await make_service(fake).search("o/r", "zeta")

        assert [r.symbol for r in results] == ["zeta"]

    @pytest.mark.asyncio
    async def test_no_matches_returns_empty_not_an_error(self):
        results = await make_service(FakeQdrant()).search("o/r", "nothing matches")

        assert results == []

    @pytest.mark.asyncio
    async def test_limit_is_respected(self):
        fake = FakeQdrant()
        fake.dense_results = [hit(i, f"f{i}.py", f"s{i}") for i in range(20)]

        results = await make_service(fake).search("o/r", "q", limit=5)

        assert len(results) == 5

    @pytest.mark.asyncio
    async def test_results_carry_citation_metadata(self):
        fake = FakeQdrant()
        fake.dense_results = [hit(1, "lib/session.py", "validate_session")]

        result = (await make_service(fake).search("o/r", "session"))[0]

        assert result.path == "lib/session.py"
        assert result.symbol == "validate_session"
        assert result.start_line == 1
        assert result.score > 0

    @pytest.mark.asyncio
    async def test_one_file_cannot_fill_the_results(self):
        """A test file matching ten ways must not bury the one chunk that implements it."""
        fake = FakeQdrant()
        fake.dense_results = [hit(i, "tests/test_cli.py", f"test_{i}") for i in range(4)] + [
            hit(10, "src/cli.py", "invoke")
        ]

        results = await make_service(fake).search("o/r", "invoke", limit=5)

        assert [r.path for r in results][:3] == ["tests/test_cli.py", "tests/test_cli.py", "src/cli.py"]
        assert len(results) == 5, "capped chunks are deferred, not dropped"


class TestSearchModes:
    """The ablation switch: each arm alone, so the eval can measure what fusion adds."""

    @pytest.mark.asyncio
    async def test_dense_mode_never_queries_bm25(self):
        fake = FakeQdrant()
        fake.keyword_results = [hit(9, "z.py", "zeta")]

        results = await make_service(fake).search("o/r", "zeta", mode="dense")

        assert results == []
        assert retrieval.SPARSE_VECTOR not in fake.queried

    @pytest.mark.asyncio
    async def test_keyword_mode_never_embeds(self, monkeypatch):
        async def fail(_query):
            raise AssertionError("keyword mode must not embed the query")

        monkeypatch.setattr(retrieval, "embed_query", fail)
        fake = FakeQdrant()
        fake.keyword_results = [hit(9, "z.py", "zeta")]

        results = await make_service(fake).search("o/r", "zeta", mode="keyword")

        assert [r.symbol for r in results] == ["zeta"]

    @pytest.mark.asyncio
    async def test_a_collection_without_bm25_searches_dense_only(self):
        """A pre-BM25 collection keeps serving rather than failing every search."""
        fake = FakeQdrant()
        fake.dense_results = [hit(1, "a.py", "alpha")]
        fake.keyword_results = [hit(9, "z.py", "zeta")]

        results = await make_service(fake, sparse=False).search("o/r", "alpha zeta")

        assert [r.symbol for r in results] == ["alpha"]
        assert fake.queried == [None]


class TestLexicalEncoding:
    def test_identifiers_split_on_case_and_underscores(self):
        assert {"send", "file", "sendfile"} <= set(retrieval.lexical_tokens("res.sendFile"))
        assert {"make", "context", "make_context"} <= set(retrieval.lexical_tokens("make_context"))

    def test_question_words_carry_no_weight(self):
        assert retrieval.lexical_tokens("how does the parser work") == ["parser", "work"]

    def test_query_terms_match_document_terms(self):
        """Query and stored chunk must hash a term to the same index, every process."""
        doc_indices, _ = retrieval.sparse_document("def validate_session(token): ...")
        query_indices, _ = retrieval.sparse_query("validate_session")

        assert set(query_indices) <= set(doc_indices)

    def test_repeated_terms_saturate(self):
        """BM25's point over raw counts: the tenth mention adds far less than the first."""
        once = dict(zip(*retrieval.sparse_document("token")))
        often = dict(zip(*retrieval.sparse_document("token " * 10)))
        index = retrieval.sparse_query("token")[0][0]

        assert once[index] < often[index] < 10 * once[index]

    @pytest.mark.asyncio
    async def test_indexing_stores_a_bm25_vector_beside_the_dense_one(self):
        fake = FakeQdrant()
        await make_service(fake).index_repository("o/r", REPO_BLOB)

        vector = fake.upserted[0].vector
        assert set(vector) == {"", retrieval.SPARSE_VECTOR}
        assert vector[retrieval.SPARSE_VECTOR].indices

    @pytest.mark.asyncio
    async def test_a_collection_without_bm25_stores_dense_only(self):
        fake = FakeQdrant()
        await make_service(fake, sparse=False).index_repository("o/r", REPO_BLOB)

        assert isinstance(fake.upserted[0].vector, list)


class TestIndexingInProgress:
    """A partial index must never be presented, or searched, as a finished one."""

    @pytest.mark.asyncio
    async def test_status_reports_progress_and_not_indexed_while_building(self, monkeypatch):
        fake = FakeQdrant()
        service = make_service(fake)
        seen = []

        async def slow_embed(texts, **_):
            # Mid-index: some points may exist, yet the index is not complete.
            fake.points = [{"path": "x"}]
            seen.append(await service.status("o/r"))
            return [[0.1] * 8 for _ in texts]

        monkeypatch.setattr(retrieval, "embed_texts", slow_embed)
        await service.index_repository("o/r", REPO_BLOB)

        assert seen and seen[0]["indexed"] is False
        assert seen[0]["progress"]["total"] > 0
        finished = await service.status("o/r")
        assert finished["indexed"] is True and "progress" not in finished

    @pytest.mark.asyncio
    async def test_search_defers_to_the_fallback_while_building(self):
        fake = FakeQdrant()
        fake.dense_results = [hit(1, "a.py", "alpha")]
        service = make_service(fake)
        service._indexing["o/r"] = {"done": 8, "total": 64}

        assert await service.search("o/r", "alpha") == []
        assert fake.queried == [], "a partial index is not even queried"

    @pytest.mark.asyncio
    async def test_a_run_that_stops_partway_is_not_searched_until_one_completes(self, monkeypatch):
        """A partial index answers from a fraction of the code (D-78): the free
        embedding quota stopped express at 320 of 520 chunks and it read as indexed."""
        async def broken(texts, **_):
            raise RuntimeError("daily embedding budget spent")

        fake = FakeQdrant(existing=[{"path": "lib/a.py", "file_sha": "old"}])
        service = make_service(fake)
        monkeypatch.setattr(retrieval, "embed_texts", broken)

        with pytest.raises(RuntimeError):
            await service.index_repository("o/r", REPO_BLOB)

        assert "o/r" not in service._indexing
        assert (await service.status("o/r"))["indexed"] is False
        assert await service.search("o/r", "session") == []

        async def working(texts, **_):
            return [[0.1] * 8 for _ in texts]

        monkeypatch.setattr(retrieval, "embed_texts", working)
        await service.index_repository("o/r", REPO_BLOB)
        assert (await service.status("o/r"))["indexed"] is True
