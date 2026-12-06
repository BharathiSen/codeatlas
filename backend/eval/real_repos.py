"""A labelled benchmark over real repositories, pinned to exact commits.

The synthetic fixture (`fixture.py`) is 15 chunks; every configuration scores
~100% on it, so it can catch a regression but cannot tell two good ideas apart.
This corpus is two real projects with their tests included — tests are the
realistic distractor, since `test/res.cookie.js` talks about cookies far more
than the code that sets them. Pinning a commit SHA keeps runs comparable: the
same bytes are chunked every time, however the upstream repository moves.

The labels were written by reading the source at these commits. Where an answer
legitimately lives in two files (a public wrapper and its implementation), both
are accepted. Queries are grouped by kind for the same reason as the fixture:
symbol lookup, paraphrase and conceptual questions fail in different ways.
"""

from __future__ import annotations

import io
import os
import tarfile
import urllib.request
from dataclasses import dataclass
from pathlib import Path

CACHE_DIR = Path(os.environ.get("EVAL_CACHE", Path.home() / ".cache" / "codeatlas-eval"))

# Large generated or vendored files say nothing about the questions asked.
_MAX_FILE_BYTES = 200_000
_TEXT_EXTENSIONS = (".py", ".js", ".ts", ".md")


@dataclass(frozen=True)
class Benchmark:
    repo: str
    sha: str
    include: tuple[str, ...]                                   # path prefixes indexed
    queries: tuple[tuple[str, tuple[str, ...], str], ...]       # (query, accepted paths, kind)


def _q(query: str, kind: str, *paths: str) -> tuple[str, tuple[str, ...], str]:
    return (query, paths, kind)


CLICK = Benchmark(
    repo="pallets/click",
    sha="08b803cf32ceb2ae6a772c62d5da42757a897d44",
    include=("src/", "tests/"),
    queries=(
        _q("make_context", "symbol", "src/click/core.py"),
        _q("get_current_context", "symbol", "src/click/globals.py"),
        _q("CliRunner", "symbol", "src/click/testing.py"),
        _q("BadParameter", "symbol", "src/click/exceptions.py"),
        _q("get_app_dir", "symbol", "src/click/utils.py"),
        _q("HelpFormatter", "symbol", "src/click/formatting.py"),
        _q("IntRange", "symbol", "src/click/types.py"),
        _q("_OptionParser", "symbol", "src/click/parser.py"),
        _q("should_strip_ansi", "symbol", "src/click/_compat.py"),
        _q("ShellComplete", "symbol", "src/click/shell_completion.py"),
        _q("pass_context", "symbol", "src/click/decorators.py"),

        _q("invoke a command in a test and capture what it prints", "paraphrase", "src/click/testing.py"),
        _q("ask the user a yes or no question", "paraphrase", "src/click/termui.py"),
        _q("show a progress bar while iterating over items", "paraphrase",
           "src/click/termui.py", "src/click/_termui_impl.py"),
        _q("open the user's text editor to edit a message", "paraphrase",
           "src/click/termui.py", "src/click/_termui_impl.py"),
        _q("wrap help text to fit the terminal width", "paraphrase",
           "src/click/formatting.py", "src/click/_textwrap.py"),
        _q("where should an application store its config files on each operating system",
           "paraphrase", "src/click/utils.py"),
        _q("error raised when a required option was not given", "paraphrase", "src/click/exceptions.py"),
        _q("add colors and bold to terminal text", "paraphrase", "src/click/termui.py"),
        _q("generate the shell script that enables tab completion", "paraphrase",
           "src/click/shell_completion.py"),
        _q("read the default value of an option from an environment variable", "paraphrase",
           "src/click/core.py"),
        _q("page long output through less", "paraphrase", "src/click/termui.py", "src/click/_termui_impl.py"),
        _q("restrict an option to a fixed set of allowed values", "paraphrase", "src/click/types.py"),
        _q("Windows console unicode input and output", "paraphrase", "src/click/_winconsole.py"),
        _q("accept a file path argument and check that it exists", "paraphrase", "src/click/types.py"),

        _q("how does a group dispatch to the chosen subcommand", "conceptual", "src/click/core.py"),
        _q("how are command line arguments split into options and positional arguments", "conceptual",
           "src/click/parser.py"),
        _q("how is the currently running context tracked", "conceptual", "src/click/globals.py"),
        _q("how does a version flag print the program version", "conceptual", "src/click/decorators.py"),
    ),
)

EXPRESS = Benchmark(
    repo="expressjs/express",
    sha="43fca52d28a422c8be48fd489cbd4f2d6152bab6",
    include=("lib/", "test/"),
    queries=(
        _q("createApplication", "symbol", "lib/express.js"),
        _q("res.sendFile", "symbol", "lib/response.js"),
        _q("compileTrust", "symbol", "lib/utils.js"),
        _q("req.acceptsLanguages", "symbol", "lib/request.js"),
        _q("app.listen", "symbol", "lib/application.js"),
        _q("View.prototype.lookup", "symbol", "lib/view.js"),
        _q("res.jsonp", "symbol", "lib/response.js"),
        _q("compileETag", "symbol", "lib/utils.js"),

        _q("set a cookie on the response", "paraphrase", "lib/response.js"),
        _q("redirect the client to another URL", "paraphrase", "lib/response.js"),
        _q("work out the client IP address when behind a proxy", "paraphrase", "lib/request.js"),
        _q("start an HTTP server listening on a port", "paraphrase", "lib/application.js"),
        _q("check whether the client's cached copy is still fresh", "paraphrase", "lib/request.js"),
        _q("pick the response format from the Accept header", "paraphrase", "lib/response.js"),
        _q("make the browser download a file as an attachment", "paraphrase", "lib/response.js"),
        _q("find the template file for a view name", "paraphrase", "lib/view.js"),
        _q("register a template engine for a file extension", "paraphrase", "lib/application.js"),
        _q("check the content type of the incoming request", "paraphrase", "lib/request.js"),
        _q("turn an application setting on or off", "paraphrase", "lib/application.js"),
        _q("parse the query string into an object", "paraphrase", "lib/utils.js", "lib/request.js"),

        _q("how does the app render a view with locals", "conceptual",
           "lib/application.js", "lib/response.js"),
        _q("what does the express() factory function return", "conceptual", "lib/express.js"),
        _q("how is a weak ETag generated", "conceptual", "lib/utils.js"),
    ),
)

BENCHMARKS = (CLICK, EXPRESS)


def _tarball(benchmark: Benchmark) -> bytes:
    """The repository at its pinned commit, downloaded once and cached."""
    name = benchmark.repo.replace("/", "-")
    cached = CACHE_DIR / f"{name}-{benchmark.sha}.tar.gz"
    if cached.exists():
        return cached.read_bytes()

    url = f"https://codeload.github.com/{benchmark.repo}/tar.gz/{benchmark.sha}"
    with urllib.request.urlopen(url, timeout=60) as response:
        data = response.read()
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    cached.write_bytes(data)
    return data


def load_corpus(benchmark: Benchmark) -> str:
    """The included files, in gitingest's banner format, so the real chunker runs.

    Read straight out of the archive in memory: nothing is extracted to disk and
    nothing from it is executed.
    """
    parts: list[str] = []
    with tarfile.open(fileobj=io.BytesIO(_tarball(benchmark)), mode="r:gz") as archive:
        for member in sorted(archive.getmembers(), key=lambda m: m.name):
            if not member.isfile() or member.size > _MAX_FILE_BYTES:
                continue
            path = member.name.split("/", 1)[1] if "/" in member.name else member.name
            if not path.startswith(benchmark.include) or not path.endswith(_TEXT_EXTENSIONS):
                continue
            extracted = archive.extractfile(member)
            if extracted is None:
                continue
            raw = extracted.read()
            if b"\0" in raw:
                continue
            banner = "=" * 48
            parts.append(f"{banner}\nFILE: {path}\n{banner}\n{raw.decode('utf-8', 'replace')}\n")
    return "\n".join(parts)
