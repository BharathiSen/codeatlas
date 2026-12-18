"""Indexing runs on the service, on content it fetched itself (D-75).

GitHub and the vector store are faked; the point is which content gets indexed,
and that one repository is not indexed twice at once or again straight away.
"""

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import main  # noqa: E402


class FakeService:
    def __init__(self):
        self.indexed: list[tuple[str, str, bool]] = []

    async def index_repository(self, repo, content, *, force=False):
        self.indexed.append((repo, content, force))
        return {"indexed": 1, "skipped": 0, "deleted": 0, "chunks": 1}


@pytest.fixture
def app(monkeypatch):
    service = FakeService()
    fetched: list[str] = []

    async def fake_fetch(link, max_file_size):
        fetched.append(link)
        return {"summary": "", "tree": "src/", "content": f"content of {link}"}

    monkeypatch.setattr(main, "fetch_github_content", fake_fetch)
    monkeypatch.setattr(main, "get_service", lambda: service)
    monkeypatch.setattr(main, "SERVICE_TOKEN", "")
    main._index_jobs.clear()
    main._last_indexed.clear()
    return TestClient(main.app), service, fetched


def test_ingest_indexes_the_content_it_fetched(app):
    client, service, fetched = app

    response = client.post("/ingest/", json={"github_link": "https://github.com/pallets/click"})

    assert response.status_code == 200
    assert fetched == ["https://github.com/pallets/click"]
    assert service.indexed == [("pallets/click", "content of https://github.com/pallets/click", False)]


def test_index_takes_a_name_and_fetches_the_code_itself(app):
    client, service, fetched = app

    response = client.post("/index/", json={"repo": "pallets/click"})

    assert response.json() == {"success": True, "data": {"scheduled": True}}
    assert fetched == ["https://github.com/pallets/click"]
    assert service.indexed[0][:2] == ("pallets/click", "content of https://github.com/pallets/click")


def test_a_recently_indexed_repository_is_not_fetched_again(app):
    client, service, fetched = app
    client.post("/ingest/", json={"github_link": "https://github.com/pallets/click"})

    response = client.post("/index/", json={"repo": "pallets/click"})

    assert response.json()["data"] == {"scheduled": False}
    assert len(fetched) == 1 and len(service.indexed) == 1


def test_force_indexes_again_even_when_recent(app):
    client, service, _ = app
    client.post("/index/", json={"repo": "pallets/click"})

    response = client.post("/index/", json={"repo": "pallets/click", "force": True})

    assert response.json()["data"] == {"scheduled": True}
    assert [force for *_, force in service.indexed] == [False, True]


def test_a_repository_already_being_indexed_is_not_queued_twice(app):
    client, service, _ = app
    main._index_jobs.add("pallets/click")

    response = client.post("/index/", json={"repo": "pallets/click"})

    assert response.json()["data"] == {"scheduled": False}
    assert service.indexed == []


def test_a_failed_run_frees_the_repository_for_the_next_map(app, monkeypatch):
    client, service, _ = app

    async def failing(*_, **__):
        raise RuntimeError("embedding quota exhausted")

    monkeypatch.setattr(service, "index_repository", failing)
    client.post("/index/", json={"repo": "pallets/click"})

    assert "pallets/click" not in main._index_jobs
    assert "pallets/click" not in main._last_indexed


def test_index_rejects_an_invalid_repository_key(app):
    client, service, _ = app

    response = client.post("/index/", json={"repo": "../etc"})

    assert response.status_code == 400
    assert service.indexed == []


def test_a_run_stopped_by_the_daily_budget_waits_before_the_next_download(app, monkeypatch):
    client, service, fetched = app

    async def spent(*_, **__):
        raise main.EmbeddingQuotaExhausted("daily embedding budget spent")

    monkeypatch.setattr(service, "index_repository", spent)
    client.post("/index/", json={"repo": "psf/requests"})

    assert client.post("/index/", json={"repo": "psf/requests"}).json()["data"] == {"scheduled": False}
    assert len(fetched) == 1
