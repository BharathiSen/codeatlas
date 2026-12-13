"""CodeAtlas repository search as an MCP server.

Lets an MCP client — Claude Desktop, Claude Code, Cursor — search any repository
CodeAtlas has indexed, with the same hybrid retrieval the web app's answers use.

It is a thin stdio client of this service's own HTTP API, not a second way into
Qdrant: `/search/` keeps its service token, its repository-key validation and its
one code path, and this process needs no vector-store credentials or embedding
model — only where the service is and its token. Indexing stays with the web app,
which ingests and indexes a repository when it is mapped.

Run:
    python backend/mcp_server.py

Configuration (environment, or the repository's root `.env`, as for the web app):
    GITINGEST_API_URL     the ingestion service, e.g. https://<backend>.onrender.com
    INGEST_SERVICE_TOKEN  its service token; unset only for a local, open service

Logs go to stderr: on the stdio transport stdout is the protocol.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Annotated

import httpx
from dotenv import load_dotenv
from pydantic import Field

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError
from mcp.types import ToolAnnotations

load_dotenv(Path(__file__).resolve().parent.parent / ".env", override=False)

# One line per request in the client's log adds nothing a failed tool call does not
# already say; quieted as in main.py.
for _noisy in ("httpx", "httpcore"):
    logging.getLogger(_noisy).setLevel(logging.WARNING)

API_URL = os.environ.get("GITINGEST_API_URL", "http://localhost:8000").rstrip("/")
SERVICE_TOKEN = os.environ.get("INGEST_SERVICE_TOKEN", "")

# The free-tier service sleeps after 15 minutes and takes about a minute to wake
# (§7). An MCP call is one a person is waiting on, but failing at 20 s — the web
# app's retrieval budget, where a fallback exists — would fail every first call.
TIMEOUT_SECONDS = 90.0

MAX_RESULTS = 20

# Tests swap in an `httpx.MockTransport`; None means the network.
transport: httpx.AsyncBaseTransport | None = None

server = FastMCP(
    name="codeatlas",
    instructions=(
        "Search public GitHub repositories that CodeAtlas has indexed. `search_code` "
        "returns the functions, classes and sections that best match a question, with "
        "file paths and line ranges to cite. A repository must have been mapped in "
        "CodeAtlas first; `index_status` says whether it has."
    ),
)

Repo = Annotated[str, Field(description="Repository as owner/name, e.g. expressjs/express")]
READ_ONLY = ToolAnnotations(readOnlyHint=True, openWorldHint=True)


async def _call(method: str, path: str, **kwargs) -> dict:
    """One request to the service, with failures turned into messages a model can act on."""
    try:
        async with httpx.AsyncClient(
            base_url=API_URL,
            headers={"x-service-token": SERVICE_TOKEN} if SERVICE_TOKEN else {},
            timeout=TIMEOUT_SECONDS,
            transport=transport,
        ) as client:
            response = await client.request(method, path, **kwargs)
    except httpx.TimeoutException as exc:
        raise ToolError(
            f"CodeAtlas did not answer within {TIMEOUT_SECONDS:.0f} s. A sleeping "
            "free-tier service can take about a minute to wake; try again."
        ) from exc
    except httpx.HTTPError as exc:
        raise ToolError(f"Could not reach CodeAtlas at {API_URL}: {exc}") from exc

    if response.status_code == 401:
        raise ToolError("CodeAtlas rejected the service token. Set INGEST_SERVICE_TOKEN to the service's token.")
    if response.status_code == 400:
        raise ToolError(response.json().get("detail", "CodeAtlas rejected the request."))
    if response.is_error:
        raise ToolError(f"CodeAtlas failed with HTTP {response.status_code}.")
    return response.json()["data"]


def _not_ready(status: dict) -> str:
    """Why a repository has nothing to search, from `/index/status`."""
    repo = status["repo"]
    if not status["available"]:
        return f"CodeAtlas's vector store is unavailable right now, so {repo} cannot be searched."
    if progress := status.get("progress"):
        return f"{repo} is still being indexed ({progress['done']} of {progress['total']} chunks)."
    if not status["chunks"]:
        return f"{repo} is not indexed. Map it in CodeAtlas first; it is indexed as it maps."
    return f"{repo} is only partly indexed ({status['chunks']} chunks)."


@server.tool(annotations=READ_ONLY)
async def search_code(
    repo: Repo,
    query: Annotated[str, Field(description="A question or identifier, e.g. 'how is the router mounted'")],
    limit: Annotated[int, Field(ge=1, le=MAX_RESULTS, description="How many chunks to return")] = 8,
) -> str:
    """Search an indexed repository with hybrid (semantic + keyword) retrieval.

    Returns the best-matching code chunks — whole functions, classes or sections —
    each with its file path and line range, best match first.
    """
    data = await _call("POST", "/search/", json={"repo": repo, "query": query, "limit": limit})
    chunks = data["chunks"]
    if not chunks:
        status = await _call("GET", "/index/status", params={"repo": repo})
        if status["indexed"]:
            return f"No code in {repo} matched {query!r}."
        return _not_ready(status)

    sections = []
    for chunk in chunks:
        heading = f"{chunk['path']}:{chunk['start_line']}-{chunk['end_line']}"
        if chunk.get("symbol"):
            heading += f" — {chunk['symbol']}"
        # A Markdown chunk can contain a ``` fence of its own; a longer one encloses it.
        fence = "````" if "```" in chunk["text"] else "```"
        sections.append(f"## {heading}\n{fence}{chunk['language']}\n{chunk['text']}\n{fence}")
    return f"{len(chunks)} chunks from {repo}, best match first.\n\n" + "\n\n".join(sections)


@server.tool(annotations=READ_ONLY)
async def index_status(repo: Repo) -> str:
    """Whether a repository is indexed in CodeAtlas, and how many chunks it holds."""
    status = await _call("GET", "/index/status", params={"repo": repo})
    if status["indexed"]:
        return f"{repo} is indexed: {status['chunks']} chunks, ready to search."
    return _not_ready(status)


if __name__ == "__main__":
    server.run()
