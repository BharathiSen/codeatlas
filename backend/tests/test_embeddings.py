"""Gemini embedding pacing (D-76): the free tier embeds 100 texts a minute.

The clock and the provider are faked; the point is how many texts go out in a
minute, and that indexing leaves room for search queries.
"""

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import embeddings  # noqa: E402


class Clock:
    def __init__(self):
        self.now = 1_000.0

    def monotonic(self):
        return self.now

    async def sleep(self, seconds):
        self.now += seconds


class FakeGemini:
    """Answers batchEmbedContents; refuses with 429 while `refuse` is above zero."""

    def __init__(self, clock):
        self.clock = clock
        self.sent: list[tuple[float, int]] = []
        self.refuse = 0
        self.refuse_day = False

    async def post(self, url, params=None, json=None):
        count = len(json["requests"])
        if self.refuse_day:
            return Response(429, {"quotaId": "EmbedContentRequestsPerDayPerProjectPerModel-FreeTier"})
        if self.refuse:
            self.refuse -= 1
            return Response(429, {})
        self.sent.append((self.clock.now, count))
        return Response(200, {"embeddings": [{"values": [0.1]} for _ in range(count)]})


class Response:
    def __init__(self, status_code, body):
        self.status_code = status_code
        self._body = body
        self.text = str(body)

    def json(self):
        return self._body


@pytest.fixture
def gemini(monkeypatch):
    clock = Clock()
    fake = FakeGemini(clock)
    monkeypatch.setattr(embeddings.time, "monotonic", clock.monotonic)
    monkeypatch.setattr(embeddings.asyncio, "sleep", clock.sleep)
    monkeypatch.setattr(embeddings, "_budget", embeddings._MinuteBudget())
    return clock, fake


def per_minute(sent, start):
    return sum(count for at, count in sent if start <= at < start + 60)


async def test_indexing_stays_within_its_share_of_the_minute(gemini):
    clock, fake = gemini
    texts = ["chunk"] * 200

    for start in range(0, len(texts), 8):
        await embeddings._embed_batch(fake, texts[start:start + 8], "RETRIEVAL_DOCUMENT")

    assert sum(count for _, count in fake.sent) == 200
    first = fake.sent[0][0]
    assert per_minute(fake.sent, first) <= 80
    assert per_minute(fake.sent, first + 60) <= 80


async def test_a_query_is_answered_while_indexing_has_used_its_share(gemini):
    clock, fake = gemini
    for _ in range(10):
        await embeddings._embed_batch(fake, ["chunk"] * 8, "RETRIEVAL_DOCUMENT")
    before = clock.now

    await embeddings._embed_batch(fake, ["how is the origin set?"], "RETRIEVAL_QUERY")

    assert clock.now == before  # no wait: the last fifth of the minute is the query's


async def test_indexing_waits_out_a_refusal_instead_of_failing(gemini):
    clock, fake = gemini
    fake.refuse = 2

    vectors = await embeddings._embed_batch(fake, ["chunk"] * 8, "RETRIEVAL_DOCUMENT")

    assert len(vectors) == 8
    assert clock.now >= 1_000.0 + 60


async def test_a_query_gives_up_quickly_so_search_can_fall_back(gemini):
    clock, fake = gemini
    fake.refuse = 5

    with pytest.raises(embeddings.EmbeddingError):
        await embeddings._embed_batch(fake, ["question"], "RETRIEVAL_QUERY")

    assert clock.now - 1_000.0 <= embeddings._QUERY_MAX_WAIT_SECONDS


async def test_one_embedding_per_text_or_an_error(gemini):
    clock, fake = gemini

    async def short(url, params=None, json=None):
        return Response(200, {"embeddings": [{"values": [0.1]}]})

    fake.post = short
    with pytest.raises(embeddings.EmbeddingError):
        await embeddings._embed_batch(fake, ["a", "b"], "RETRIEVAL_DOCUMENT")


async def test_indexing_stops_at_its_share_of_the_day_and_leaves_the_rest_for_questions(gemini, monkeypatch):
    clock, fake = gemini
    monkeypatch.setattr(embeddings, "_TEXTS_PER_DAY", 40)  # indexing may use 32

    for _ in range(4):
        await embeddings._embed_batch(fake, ["chunk"] * 8, "RETRIEVAL_DOCUMENT")
    with pytest.raises(embeddings.EmbeddingQuotaExhausted):
        await embeddings._embed_batch(fake, ["chunk"] * 8, "RETRIEVAL_DOCUMENT")

    assert len(await embeddings._embed_batch(fake, ["a question"], "RETRIEVAL_QUERY")) == 1


async def test_a_daily_refusal_stops_at_once_instead_of_waiting(gemini):
    clock, fake = gemini
    fake.refuse_day = True

    with pytest.raises(embeddings.EmbeddingQuotaExhausted):
        await embeddings._embed_batch(fake, ["chunk"] * 8, "RETRIEVAL_DOCUMENT")
    assert clock.now == 1_000.0  # no minute-long waits for a quota that resets tomorrow

    fake.refuse_day = False
    with pytest.raises(embeddings.EmbeddingQuotaExhausted):  # remembered: nothing sent
        await embeddings._embed_batch(fake, ["chunk"], "RETRIEVAL_DOCUMENT")
