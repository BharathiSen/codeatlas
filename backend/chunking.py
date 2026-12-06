"""AST-aware chunking of repository files.

Splitting code on a fixed character window cuts through the middle of functions,
which produces chunks that retrieve well on keywords and explain nothing. This
module walks the tree-sitter syntax tree instead and emits one chunk per
definition, so a retrieved chunk is a thing a developer would recognise: a whole
function, class or method. A class too large for one chunk is split into its
methods, and the code between definitions is kept as blocks, so every line of a
file is retrievable.

Files in languages without a grammar, and prose files, fall back to a
paragraph-aware window — still better than a blind character split.
"""

from __future__ import annotations

import hashlib
import logging
import re
from dataclasses import dataclass, field, asdict
from typing import Iterable

"""
Grammar loading is deferred to the first parse rather than done at import.

`main.py` imports this module transitively, and uvicorn imports the whole tree
*before* it binds a port. On a cold Render Free instance that delay is the
difference between a served request and a 502 from the edge, because nothing is
listening yet. Nothing here is needed until a repository is actually chunked, so
nothing here is loaded until then. See D-41.
"""
_get_parser = None
_PARSERS_AVAILABLE: bool | None = None  # None = not yet attempted


def _parser_for(language: str):
    """A tree-sitter parser for `language`, or None if grammars are unavailable.

    The import is attempted once and the outcome cached, so a missing wheel costs
    one failed import rather than one per file.
    """
    global _get_parser, _PARSERS_AVAILABLE

    if _PARSERS_AVAILABLE is None:
        try:
            from tree_sitter_language_pack import get_parser

            _get_parser = get_parser
            _PARSERS_AVAILABLE = True
        except Exception:  # pragma: no cover - exercised only when the wheel is missing
            _PARSERS_AVAILABLE = False

    if not _PARSERS_AVAILABLE:
        return None

    # Obtaining a parser can fail per-language and at call time, not just at
    # import: since 1.x the grammar pack fetches parsers from a GitHub release on
    # first use, so a network blip raises DownloadError here. Chunking must
    # survive that the same way it survives a broken grammar — by windowing the
    # file — because losing a repository to a transient 503 is not an acceptable
    # trade for AST-shaped chunks. The caller falls back when this returns None.
    try:
        return _get_parser(language)
    except Exception as exc:
        logger.warning("Parser unavailable for %s; windowing instead: %s", language, exc)
        return None

logger = logging.getLogger(__name__)

# Extension -> tree-sitter grammar. Only languages we can actually parse.
LANGUAGE_BY_EXTENSION: dict[str, str] = {
    ".py": "python",
    ".ts": "typescript",
    ".tsx": "tsx",
    ".js": "javascript",
    ".jsx": "javascript",
    ".go": "go",
    ".rs": "rust",
    ".java": "java",
    ".rb": "ruby",
    ".php": "php",
    ".c": "c",
    ".h": "c",
    ".cpp": "cpp",
    ".hpp": "cpp",
    ".cs": "csharp",
}

# Node types that represent a nameable, self-contained definition.
# Bump when a change to chunking changes what is stored for unchanged content —
# it is folded into `file_sha`, so the next index re-chunks every file once.
CHUNKER_VERSION = "2"

DEFINITION_NODES = {
    "function_definition",
    "function_declaration",
    "function_item",
    "method_definition",
    "method_declaration",
    "class_definition",
    "class_declaration",
    "class_specifier",
    "struct_item",
    "impl_item",
    "interface_declaration",
    "type_alias_declaration",
    "enum_declaration",
    "lexical_declaration",       # exported consts, common in TS/JS
    "variable_declaration",
    "export_statement",
    "decorated_definition",      # Python `@decorator` + def/class
}

# A chunk larger than this is split further; smaller ones merge with a sibling.
MAX_CHUNK_CHARS = 6_000
MIN_CHUNK_CHARS = 120
# Prose/unknown-language window.
FALLBACK_WINDOW_CHARS = 2_400
FALLBACK_OVERLAP_CHARS = 240


@dataclass
class Chunk:
    """One retrievable unit, with enough metadata to cite and to filter on."""

    id: str
    path: str
    language: str
    kind: str                    # "definition" | "block" | "prose"
    symbol: str | None
    start_line: int
    end_line: int
    text: str
    file_sha: str
    symbols: list[str] = field(default_factory=list)

    def to_payload(self) -> dict:
        payload = asdict(self)
        payload.pop("id", None)
        return payload


def file_sha(content: str) -> str:
    """Content hash for a single file — the unit of incremental re-indexing.

    Salted with `CHUNKER_VERSION` because the stored chunks are a function of the
    content *and* of how it was cut. Without the salt, an improved chunker never
    reaches an already-indexed repository: every file still hashes the same, so
    incremental indexing skips all of them and the old chunks live on.
    """
    salted = f"{CHUNKER_VERSION}:{content}"
    return hashlib.sha256(salted.encode("utf-8", "replace")).hexdigest()[:16]


def chunk_id(path: str, start_line: int, sha: str, ordinal: int = 0) -> str:
    """Stable, collision-resistant id. Qdrant needs an unsigned 64-bit int.

    `ordinal` separates chunks that start on the same line — every window of a
    minified one-line file does — which would otherwise share an id and silently
    overwrite each other on upsert.
    """
    raw = f"{path}:{start_line}:{sha}" + (f":{ordinal}" if ordinal else "")
    return str(int(hashlib.sha256(raw.encode("utf-8")).hexdigest()[:15], 16))


def language_for(path: str) -> str | None:
    for ext, lang in LANGUAGE_BY_EXTENSION.items():
        if path.endswith(ext):
            return lang
    return None


def _node_name(node, source: bytes) -> str | None:
    """Best-effort identifier for a definition node."""
    for child in node.children:
        if child.type in {"identifier", "type_identifier", "field_identifier", "property_identifier"}:
            return source[child.start_byte:child.end_byte].decode("utf-8", "replace")
    # `export const x = …` and similar wrap the real declaration one level down.
    for child in node.children:
        name = _node_name(child, source) if child.children else None
        if name:
            return name
    return None


def _window(text: str, path: str, sha: str, language: str, kind: str, line_offset: int = 0) -> list[Chunk]:
    """Split oversized or unparseable text on blank lines where possible."""
    chunks: list[Chunk] = []
    step = FALLBACK_WINDOW_CHARS - FALLBACK_OVERLAP_CHARS
    position = 0

    while position < len(text):
        window = text[position:position + FALLBACK_WINDOW_CHARS]

        # Prefer to end on a blank line so a chunk rarely stops mid-thought.
        if position + FALLBACK_WINDOW_CHARS < len(text):
            split = window.rfind("\n\n")
            if split > FALLBACK_WINDOW_CHARS // 2:
                window = window[:split]

        start_line = line_offset + text[:position].count("\n") + 1
        end_line = start_line + window.count("\n")

        if len(window.strip()) >= MIN_CHUNK_CHARS:
            chunks.append(
                Chunk(
                    id=chunk_id(path, start_line, sha),
                    path=path,
                    language=language,
                    kind=kind,
                    symbol=None,
                    start_line=start_line,
                    end_line=end_line,
                    text=window,
                    file_sha=sha,
                )
            )

        position += max(len(window), step)

    return chunks


# Comments directly above a definition document it (JSDoc, a `#` block) and are
# kept with that definition rather than with the code before it.
_COMMENT_NODES = {"comment", "line_comment", "block_comment"}

# Right-hand sides that make an assignment a definition. Express defines its whole
# API as `res.cookie = function (…) {…}`; without this, none of it is a definition.
_ASSIGNED_DEFINITIONS = {"function_expression", "function", "arrow_function", "class", "generator_function"}

# Declarations that are definitions at module level but ordinary statements inside
# a function body — `const total = …` in a method is not a unit worth citing alone.
_MODULE_LEVEL_ONLY = {"lexical_declaration", "variable_declaration"}

# How far an oversized node is unwrapped looking for definitions inside it. An
# IIFE-wrapped module (`(function () { … }())`) needs five levels; real code that
# nests definitions deeper than this does not exist in practice.
_MAX_DEPTH = 8


def _assigned_value(node):
    """The function or class assigned by `target = function …`, else None."""
    if node.type != "expression_statement" or not node.named_children:
        return None
    expression = node.named_children[0]
    if expression.type != "assignment_expression":
        return None
    value = expression.child_by_field_name("right")
    while value is not None and value.type == "assignment_expression":  # a = b = function …
        value = value.child_by_field_name("right")
    return value if value is not None and value.type in _ASSIGNED_DEFINITIONS else None


def _definition_name(node, source: bytes, in_definition: bool) -> tuple[bool, str | None]:
    """Whether `node` defines something, and its name when it has one."""
    if node.type == "decorated_definition":
        inner = node.child_by_field_name("definition")
        return True, _node_name(inner, source) if inner is not None else None
    if node.type in _MODULE_LEVEL_ONLY and in_definition:
        return False, None
    if node.type in DEFINITION_NODES:
        return True, _node_name(node, source)
    if _assigned_value(node) is not None:
        target = node.named_children[0].child_by_field_name("left")
        return True, source[target.start_byte:target.end_byte].decode("utf-8", "replace")
    return False, None


def _body_of(node):
    """The node whose children are a definition's members or statements."""
    inner = node
    if node.type == "decorated_definition":
        inner = node.child_by_field_name("definition")
    elif node.type == "export_statement":
        inner = node.child_by_field_name("declaration")
    elif node.type == "expression_statement":
        inner = _assigned_value(node)
    if inner is None:
        return node
    body = inner.child_by_field_name("body")
    return body if body is not None else inner


class _FileChunker:
    """Cuts one parsed file into chunks that, together, cover all of its code.

    Every top-level node is either a definition — emitted whole, with the comments
    directly above it — or ordinary code, which is gathered into `block` chunks
    rather than dropped. Before this, only nodes of a listed type were kept: the
    imports, wiring and assignment-style definitions between them were never
    indexed, so a question about them could not be answered from the repository
    (Express's `lib/application.js` was 1% covered). A definition too large for
    one chunk is split along its own members — a class into its methods, named
    `Class.method` — and only windowed when it has none.
    """

    def __init__(self, source: bytes, path: str, sha: str, language: str) -> None:
        self.source = source
        self.path = path
        self.sha = sha
        self.language = language

    def collect(self, nodes, start: int, end: int, scope: str | None, depth: int,
                in_definition: bool) -> tuple[list[Chunk], int]:
        """Chunk the byte range [start, end) whose syntax nodes are `nodes`."""
        chunks: list[Chunk] = []
        definitions = 0
        gap_start = start   # first byte not yet emitted
        gap: list = []      # nodes since then that are not definitions

        def flush(until: int) -> None:
            chunks.extend(self._blocks(gap_start, until, scope))

        for node in nodes:
            is_definition, name = _definition_name(node, self.source, in_definition)
            size = node.end_byte - node.start_byte

            if is_definition and size >= MIN_CHUNK_CHARS:
                lead = len(gap)
                while lead and gap[lead - 1].type in _COMMENT_NODES:
                    lead -= 1
                begin = gap_start
                if lead:
                    flush(gap[lead - 1].end_byte)
                    begin = gap[lead].start_byte if lead < len(gap) else node.start_byte
                symbol = f"{scope}.{name}" if scope and name else (name or scope)
                chunks.extend(self._definition(node, begin, symbol, depth))
                definitions += 1
            elif size > MAX_CHUNK_CHARS and depth < _MAX_DEPTH and node.child_count:
                # A wrapper — an IIFE, an `if TYPE_CHECKING:` block — may hold
                # definitions; unwrap it rather than window across them.
                flush(node.start_byte)
                inner, found = self.collect(node.children, node.start_byte, node.end_byte,
                                            scope, depth + 1, in_definition)
                chunks.extend(inner if found else self._blocks(node.start_byte, node.end_byte, scope))
                definitions += found
            else:
                # Close the running block at a statement boundary before it grows
                # past one chunk, so plain code is never cut mid-statement.
                if gap and node.end_byte - gap_start > MAX_CHUNK_CHARS:
                    flush(gap[-1].end_byte)
                    gap_start = gap[-1].end_byte
                    gap = []
                gap.append(node)
                continue

            gap_start = node.end_byte
            gap = []

        flush(end)
        return chunks, definitions

    def _definition(self, node, begin: int, symbol: str | None, depth: int) -> list[Chunk]:
        if node.end_byte - begin <= MAX_CHUNK_CHARS:
            chunk = self._chunk(begin, node.end_byte, "definition", symbol)
            if chunk:
                chunk.symbols = [symbol] if symbol else []
            return [chunk] if chunk else []

        if depth < _MAX_DEPTH:
            # The region starts at the definition, so its signature, docstring and
            # attributes land with whatever comes first in the body.
            inner, found = self.collect(_body_of(node).children, begin, node.end_byte,
                                        symbol, depth + 1, in_definition=True)
            if found:
                return inner

        # A very large definition with no members still needs splitting, but
        # keeps its identity.
        parts = self._blocks(begin, node.end_byte, symbol)
        for part in parts:
            part.symbol = symbol
        return parts

    def _blocks(self, start: int, end: int, scope: str | None) -> list[Chunk]:
        """Ordinary code in [start, end): one chunk, or windows when oversized."""
        if end - start <= MAX_CHUNK_CHARS:
            chunk = self._chunk(start, end, "block", scope or "<module>")
            return [chunk] if chunk else []

        line = self.source.count(b"\n", 0, start)
        text = self.source[start:end].decode("utf-8", "replace")
        parts = _window(text, self.path, self.sha, self.language, "block", line_offset=line)
        for part in parts:
            part.symbol = scope or "<module>"
        return parts

    def _chunk(self, start: int, end: int, kind: str, symbol: str | None) -> Chunk | None:
        text = self.source[start:end].decode("utf-8", "replace")
        if len(text.strip()) < MIN_CHUNK_CHARS:
            return None

        # Drop whole blank lines at either edge, keeping the first line's indent.
        stripped = text.lstrip("\r\n \t")
        leading = text[:len(text) - len(stripped)]
        cut = leading.rfind("\n") + 1
        text = text[cut:].rstrip()

        start_line = self.source.count(b"\n", 0, start) + leading[:cut].count("\n") + 1
        return Chunk(
            id=chunk_id(self.path, start_line, self.sha),
            path=self.path,
            language=self.language,
            kind=kind,
            symbol=symbol,
            start_line=start_line,
            end_line=start_line + text.count("\n"),
            text=text,
            file_sha=self.sha,
        )


def chunk_file(path: str, content: str) -> list[Chunk]:
    """Chunk a single file, AST-aware where a grammar exists."""
    if not content or not content.strip():
        return []

    sha = file_sha(content)
    language = language_for(path)

    if not language:
        return _window(content, path, sha, "text", "prose")

    parser = _parser_for(language)
    if parser is None:
        return _window(content, path, sha, language, "prose")

    try:
        source = content.encode("utf-8", "replace")
        tree = parser.parse(source)
    except Exception as exc:  # a broken grammar must not lose the file
        logger.warning("Parse failed for %s (%s); windowing instead: %s", path, language, exc)
        return _window(content, path, sha, language, "prose")

    chunks, definitions = _FileChunker(source, path, sha, language).collect(
        tree.root_node.children, 0, len(source), None, 0, in_definition=False
    )
    if not definitions:
        return _window(content, path, sha, language, "prose")

    # Chunks that start on the same line would share an id and overwrite each
    # other in the store.
    seen: set[str] = set()
    for ordinal, chunk in enumerate(chunks):
        if chunk.id in seen:
            chunk.id = chunk_id(path, chunk.start_line, sha, ordinal)
        seen.add(chunk.id)

    return chunks


_FILE_HEADER = re.compile(r"^={10,}\s*\nFILE:\s*(.+?)\s*\n={10,}\s*$", re.MULTILINE)


def split_gitingest_content(content: str) -> list[tuple[str, str]]:
    """Recover per-file text from gitingest's concatenated output.

    gitingest emits one flat blob separated by `====\\nFILE: path\\n====`
    banners. Chunking needs file boundaries back, because a chunk without a
    path cannot be cited.
    """
    matches = list(_FILE_HEADER.finditer(content))
    if not matches:
        return [("repository", content)]

    files: list[tuple[str, str]] = []
    for index, match in enumerate(matches):
        path = match.group(1).strip()
        start = match.end()
        end = matches[index + 1].start() if index + 1 < len(matches) else len(content)
        files.append((path, content[start:end]))

    return files


def chunk_repository(content: str) -> list[Chunk]:
    """Chunk a whole ingested repository."""
    chunks: list[Chunk] = []
    for path, text in split_gitingest_content(content):
        chunks.extend(chunk_file(path, text))
    return chunks


def chunk_texts(chunks: Iterable[Chunk]) -> list[str]:
    """Embedding input: the path and symbol are part of what makes a chunk findable."""
    return [
        f"{chunk.path}"
        + (f" — {chunk.symbol}" if chunk.symbol else "")
        + f"\n\n{chunk.text}"
        for chunk in chunks
    ]
