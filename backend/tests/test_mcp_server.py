"""The MCP server, driven through a real MCP client against a stubbed service.

The client is connected in-process, so tool discovery, argument validation and
error reporting are exercised as Claude or Cursor would see them; only the HTTP
service behind the tools is replaced.
"""

import json
import subprocess
import sys
from pathlib import Path

import httpx
import pytest
from mcp.shared.memory import create_connected_server_and_client_session as connect

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import mcp_server  # noqa: E402

CHUNK = {
    "path": "lib/router/index.js",
    "symbol": "proto.handle",
    "language": "javascript",
    "kind": "function",
    "start_line": 136,
    "end_line": 290,
    "text": "proto.handle = function handle(req, res, out) {",
    "score": 0.03,
}


@pytest.fixture
def service(monkeypatch):
    """Route the server's requests to `responses[(method, path)]`; record what was sent."""
    responses: dict = {}
    sent: list[httpx.Request] = []

    def handle(request: httpx.Request) -> httpx.Response:
        sent.append(request)
        reply = responses[(request.method, request.url.path)]
        if isinstance(reply, Exception):
            raise reply
        return reply

    monkeypatch.setattr(mcp_server, "transport", httpx.MockTransport(handle))
    monkeypatch.setattr(mcp_server, "SERVICE_TOKEN", "secret")
    return responses, sent


def status(**data) -> httpx.Response:
    return httpx.Response(200, json={"success": True, "data": {
        "repo": "expressjs/express", "chunks": 0, "indexed": False, "available": True, **data,
    }})


async def call(name: str, **arguments):
    async with connect(mcp_server.server) as client:
        result = await client.call_tool(name, arguments)
    return result.isError, result.content[0].text


async def test_lists_both_tools_as_read_only():
    async with connect(mcp_server.server) as client:
        tools = {tool.name: tool for tool in (await client.list_tools()).tools}

    assert set(tools) == {"search_code", "index_status"}
    assert all(tool.annotations.readOnlyHint for tool in tools.values())
    assert tools["search_code"].inputSchema["required"] == ["repo", "query"]


async def test_search_returns_citable_chunks_and_sends_the_service_token(service):
    responses, sent = service
    responses[("POST", "/search/")] = httpx.Response(200, json={"success": True, "data": {"chunks": [CHUNK]}})

    is_error, text = await call("search_code", repo="expressjs/express", query="how are routes matched", limit=5)

    assert not is_error
    assert "## lib/router/index.js:136-290 — proto.handle" in text
    assert "```javascript\nproto.handle = function" in text
    assert sent[0].headers["x-service-token"] == "secret"
    assert b'"limit":5' in sent[0].content


async def test_an_unindexed_repository_is_explained_not_reported_as_no_matches(service):
    responses, _ = service
    responses[("POST", "/search/")] = httpx.Response(200, json={"success": True, "data": {"chunks": []}})
    responses[("GET", "/index/status")] = status()

    is_error, text = await call("search_code", repo="expressjs/express", query="router")

    assert not is_error
    assert "is not indexed" in text


async def test_reports_indexing_progress(service):
    responses, _ = service
    responses[("GET", "/index/status")] = status(chunks=64, progress={"done": 64, "total": 331})

    _, text = await call("index_status", repo="expressjs/express")

    assert "still being indexed (64 of 331 chunks)" in text


async def test_a_wrong_token_is_an_error_that_names_the_fix(service):
    responses, _ = service
    responses[("POST", "/search/")] = httpx.Response(401, json={"detail": "Invalid or missing service token"})

    is_error, text = await call("search_code", repo="expressjs/express", query="router")

    assert is_error
    assert "INGEST_SERVICE_TOKEN" in text


async def test_a_sleeping_service_is_an_error_that_says_to_retry(service):
    responses, _ = service
    responses[("GET", "/index/status")] = httpx.ReadTimeout("timed out")

    is_error, text = await call("index_status", repo="expressjs/express")

    assert is_error
    assert "try again" in text


async def test_limit_is_bounded_before_any_request(service):
    _, sent = service

    is_error, _ = await call("search_code", repo="expressjs/express", query="router", limit=500)

    assert is_error
    assert sent == []


def test_accepts_the_classic_handshake_after_a_newer_protocol_probe():
    """Claude Code opens with a 2026-07-28 request, then falls back to `initialize`.

    `mcp` 2.x locked the stdio connection to the newer protocol on that first
    request and refused the fallback with -32022, so Claude Code could not connect
    at all while the SDK's own client could (D-58). Replayed here over real stdio.
    """
    server = subprocess.Popen(
        [sys.executable, str(Path(mcp_server.__file__))],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
    )

    def request(id_: int, method: str, params: dict) -> dict:
        server.stdin.write(json.dumps({"jsonrpc": "2.0", "id": id_, "method": method, "params": params}) + "\n")
        server.stdin.flush()
        return json.loads(server.stdout.readline())

    try:
        request(0, "tools/list", {"_meta": {"io.modelcontextprotocol/protocolVersion": "2026-07-28"}})
        reply = request(1, "initialize", {
            "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "test", "version": "0"},
        })
    finally:
        server.kill()
        server.communicate()

    assert "error" not in reply
    assert reply["result"]["serverInfo"]["name"] == "codeatlas"
