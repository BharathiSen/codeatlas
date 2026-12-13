"""The cost report the real-repository eval prints beside recall (Appendix H, 5.10).

The numbers it summarises come from real searches; what is pinned here is the
arithmetic, so a README figure means what it says.
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from eval.run_eval import summarise_cost  # noqa: E402


def test_tokens_are_estimated_the_way_the_answer_route_estimates_them():
    # Four characters a token, rounded up — `estimateTokens` in prompt-generator.ts.
    report = summarise_cost(corpus_chars=4_001, retrieved_chars=[400, 800], search_ms=[10.0, 20.0])

    assert report["whole_tokens"] == 1_001
    assert report["retrieved_tokens_mean"] == 150


def test_saving_compares_the_average_retrieved_context_with_the_whole_corpus():
    report = summarise_cost(corpus_chars=400_000, retrieved_chars=[20_000, 40_000], search_ms=[1.0])

    # 7,500 tokens on average against 100,000.
    assert report["saving"] == 0.925


def test_reports_the_tail_not_only_the_mean():
    report = summarise_cost(
        corpus_chars=40_000,
        retrieved_chars=[4_000] * 19 + [36_000],
        search_ms=[float(ms) for ms in range(1, 101)],
    )

    assert report["retrieved_tokens_p95"] == 1_000
    assert report["retrieved_tokens_max"] == 9_000
    assert report["search_ms_p50"] == 50.0
    assert report["search_ms_p95"] == 95.0
