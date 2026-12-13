"""Measure retrieval quality.

Indexes a labelled fixture, runs every query, and reports recall@k and MRR —
overall and broken down by query kind, because a change that helps exact-symbol
lookup can quietly hurt paraphrase matching and an aggregate number hides that.

Usage:
    python -m eval.run_eval                        # active provider
    EMBEDDING_PROVIDER=local python -m eval.run_eval
    python -m eval.run_eval --compare              # gemini vs local, side by side
    python -m eval.run_eval --real                 # pinned real repositories
    python -m eval.run_eval --real --ablate        # ... and each retrieval arm alone

`--real` also prints a cost report per repository: search latency, and the
tokens the retrieved context costs against sending the whole corpus — what the
answer route's fallback would do.

The harness is what turns three open opinions into measurements: whether local
384-dim vectors retrieve as well as hosted 768-dim ones, whether a reranker earns
its latency, and whether a chunking change helped or hurt.
"""

from __future__ import annotations

import argparse
import asyncio
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from eval.fixture import CORPUS, QUERIES, REPO  # noqa: E402

K_VALUES = (1, 3, 5)

# Chunks the answer route asks for — `RETRIEVAL_CHUNK_LIMIT` in lib/retrieval.ts.
PRODUCTION_CHUNK_LIMIT = 14
MODES = ("hybrid", "dense", "keyword")

# (query, accepted paths, kind) — the fixture names one path per query.
Query = tuple[str, tuple[str, ...], str]
FIXTURE_QUERIES: list[Query] = [(q, (path,), kind) for q, path, kind in QUERIES]


async def _index(collection: str, repo: str, corpus: str):
    """A service over a clean collection holding `corpus`, and the indexing stats."""
    # Imported here so EMBEDDING_PROVIDER can be set before module import.
    import importlib
    import embeddings
    import retrieval

    importlib.reload(embeddings)
    importlib.reload(retrieval)

    service = retrieval.RetrievalService(collection=collection)

    # Start from a clean collection so a previous run cannot flatter this one.
    try:
        await service._client.delete_collection(collection)
    except Exception:
        pass
    service._ready = False

    started = time.time()
    stats = await service.index_repository(repo, corpus, force=True)
    return service, stats, time.time() - started


async def _score(service, repo: str, queries: list[Query], mode: str = "hybrid") -> dict:
    """Run every query and score where the first accepted path ranks."""
    import embeddings

    hits = {k: 0 for k in K_VALUES}
    by_kind: dict[str, dict] = {}
    reciprocal_ranks: list[float] = []
    misses: list[tuple[str, tuple[str, ...], list[str]]] = []

    for query, expected, kind in queries:
        results = await service.search(repo, query, limit=max(K_VALUES), mode=mode)
        paths = [r.path for r in results]

        bucket = by_kind.setdefault(kind, {"total": 0, **{k: 0 for k in K_VALUES}})
        bucket["total"] += 1

        rank = next((i + 1 for i, path in enumerate(paths) if path in expected), None)
        reciprocal_ranks.append(1.0 / rank if rank else 0.0)

        if rank is None:
            misses.append((query, expected, paths[:3]))

        for k in K_VALUES:
            if rank is not None and rank <= k:
                hits[k] += 1
                bucket[k] += 1

    total = len(queries)
    return {
        "mode": mode,
        "recall": {k: hits[k] / total for k in K_VALUES},
        "mrr": sum(reciprocal_ranks) / total,
        "by_kind": by_kind,
        "misses": misses,
        "queries": total,
        "dimensions": embeddings.embedding_dimensions(),
        "provider": embeddings.PROVIDER,
    }


def _tokens(chars: int) -> int:
    """Four characters a token, rounded up — the answer route's `estimateTokens`."""
    return -(-chars // 4)


def _nearest_rank(values: list[float], p: float) -> float:
    ordered = sorted(values)
    rank = max(1, -(-len(ordered) * p // 100))
    return ordered[int(min(rank, len(ordered))) - 1]


def summarise_cost(corpus_chars: int, retrieved_chars: list[int], search_ms: list[float]) -> dict:
    """What retrieval costs and saves, from per-query measurements.

    `saving` compares the mean retrieved context with the whole corpus. Both are
    context only — the tree, instructions and history are added to either prompt
    alike, so they are left out of both sides.
    """
    retrieved = [_tokens(chars) for chars in retrieved_chars]
    whole = _tokens(corpus_chars)
    mean = sum(retrieved) / len(retrieved)
    return {
        "whole_tokens": whole,
        "retrieved_tokens_mean": round(mean),
        "retrieved_tokens_p95": _nearest_rank(retrieved, 95),
        "retrieved_tokens_max": max(retrieved),
        "saving": round(1 - mean / whole, 3),
        "search_ms_p50": round(_nearest_rank(search_ms, 50), 1),
        "search_ms_p95": round(_nearest_rank(search_ms, 95), 1),
    }


async def _cost(service, repo: str, corpus: str, queries: list[Query]) -> dict:
    """Search every query as production does and price the context it returns."""
    retrieved_chars: list[int] = []
    search_ms: list[float] = []
    for query, _, _ in queries:
        started = time.perf_counter()
        results = await service.search(repo, query, limit=PRODUCTION_CHUNK_LIMIT)
        search_ms.append((time.perf_counter() - started) * 1000)
        retrieved_chars.append(sum(len(r.text) for r in results))
    return summarise_cost(len(corpus), retrieved_chars, search_ms)


async def _evaluate(collection: str) -> dict:
    """Index the fixture into `collection`, then score every query against it."""
    service, stats, index_seconds = await _index(collection, REPO, CORPUS)
    result = await _score(service, REPO, FIXTURE_QUERIES)
    return {
        **result,
        "collection": collection,
        "chunks": stats.get("indexed", 0),
        "index_seconds": index_seconds,
    }


def _report(result: dict) -> None:
    print(f"\n  provider   : {result['provider']} ({result['dimensions']} dims)")
    print(f"  indexed    : {result['chunks']} chunks in {result['index_seconds']:.1f}s")
    print(f"  MRR        : {result['mrr']:.3f}")
    for k in K_VALUES:
        print(f"  recall@{k}   : {result['recall'][k]:.1%}")

    print("\n  by query kind:")
    for kind, bucket in sorted(result["by_kind"].items()):
        scores = "  ".join(f"@{k} {bucket[k]}/{bucket['total']}" for k in K_VALUES)
        print(f"    {kind:12} {scores}")

    if result["misses"]:
        print("\n  missed entirely (not in top 5):")
        for query, expected, got in result["misses"]:
            print(f"    {query!r}")
            print(f"      expected {' or '.join(expected)}, got {got}")


def _table(rows: list[tuple[str, dict]]) -> None:
    """One line per configuration, as a markdown table the README can quote."""
    print("\n| configuration | queries | recall@1 | recall@3 | recall@5 | MRR |")
    print("| --- | --- | --- | --- | --- | --- |")
    for label, result in rows:
        recall = result["recall"]
        print(
            f"| {label} | {result['queries']} | {recall[1]:.1%} | {recall[3]:.1%} "
            f"| {recall[5]:.1%} | {result['mrr']:.3f} |"
        )


async def _real(modes: tuple[str, ...]) -> dict[str, dict]:
    """Score the pinned real-repository benchmark; returns pooled results per mode."""
    from eval.real_repos import BENCHMARKS, load_corpus

    pooled: dict[str, list[tuple[dict, int]]] = {mode: [] for mode in modes}
    rows: list[tuple[str, dict]] = []
    costs: list[tuple[str, dict]] = []

    for benchmark in BENCHMARKS:
        collection = "codeatlas_eval_" + benchmark.repo.replace("/", "_")
        corpus = load_corpus(benchmark)
        service, stats, seconds = await _index(collection, benchmark.repo, corpus)
        print(
            f"\n{'=' * 62}\n  {benchmark.repo} @ {benchmark.sha[:7]}: "
            f"{stats.get('indexed', 0)} chunks in {seconds:.1f}s\n{'=' * 62}"
        )

        queries = list(benchmark.queries)
        for mode in modes:
            result = await _score(service, benchmark.repo, queries, mode)
            result.update(chunks=stats.get("indexed", 0), index_seconds=seconds)
            print(f"\n  -- {mode} --")
            _report(result)
            rows.append((f"{benchmark.repo} · {mode}", result))
            pooled[mode].append((result, len(queries)))

        costs.append((benchmark.repo, await _cost(service, benchmark.repo, corpus, queries)))

    # Pool by query, not by repository, so each query counts once.
    overall: dict[str, dict] = {}
    for mode, parts in pooled.items():
        total = sum(n for _, n in parts)
        overall[mode] = {
            "queries": total,
            "recall": {k: sum(r["recall"][k] * n for r, n in parts) / total for k in K_VALUES},
            "mrr": sum(r["mrr"] * n for r, n in parts) / total,
        }
        rows.append((f"**all · {mode}**", overall[mode]))

    _table(rows)

    print("\n| repository | whole corpus | retrieved context (mean · p95 · max) | saved | search p50 · p95 |")
    print("| --- | --- | --- | --- | --- |")
    for repo, c in costs:
        print(
            f"| {repo} | {c['whole_tokens']:,} tok | {c['retrieved_tokens_mean']:,} · "
            f"{c['retrieved_tokens_p95']:,} · {c['retrieved_tokens_max']:,} tok | {c['saving']:.1%} "
            f"| {c['search_ms_p50']:.0f} · {c['search_ms_p95']:.0f} ms |"
        )
    return overall


async def _main() -> int:
    parser = argparse.ArgumentParser(description="Measure retrieval quality")
    parser.add_argument("--compare", action="store_true",
                        help="run both providers and print them side by side")
    parser.add_argument("--real", action="store_true",
                        help="score the pinned real-repository benchmark (downloads two repos once)")
    parser.add_argument("--ablate", action="store_true",
                        help="with --real: also score the dense-only and keyword-only arms")
    parser.add_argument("--min-recall", type=float, metavar="FRACTION",
                        help="with --real: exit 1 if hybrid recall@5 falls below this, e.g. 0.9")
    args = parser.parse_args()

    if args.real:
        overall = await _real(MODES if args.ablate else ("hybrid",))
        recall = overall["hybrid"]["recall"][5]
        if args.min_recall is not None and recall < args.min_recall:
            print(f"\nFAIL: hybrid recall@5 {recall:.1%} is below the {args.min_recall:.0%} gate")
            return 1
        return 0

    if not args.compare:
        _report(await _evaluate(os.environ.get("EVAL_COLLECTION", "codeatlas_eval")))
        return 0

    results = []
    for provider in ("gemini", "local"):
        os.environ["EMBEDDING_PROVIDER"] = provider
        print(f"\n{'=' * 62}\n  evaluating: {provider}\n{'=' * 62}")
        try:
            result = await _evaluate(f"codeatlas_eval_{provider}")
            results.append(result)
            _report(result)
        except Exception as exc:
            print(f"  FAILED: {exc}")

    if len(results) == 2:
        print(f"\n{'=' * 62}\n  comparison\n{'=' * 62}")
        header = f"  {'metric':<14}" + "".join(f"{r['provider']:>12}" for r in results)
        print(header)
        print(f"  {'MRR':<14}" + "".join(f"{r['mrr']:>12.3f}" for r in results))
        for k in K_VALUES:
            print(f"  {'recall@' + str(k):<14}" + "".join(f"{r['recall'][k]:>11.1%} " for r in results))
        print(f"  {'index time':<14}" + "".join(f"{r['index_seconds']:>11.1f}s" for r in results))

    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(_main()))
