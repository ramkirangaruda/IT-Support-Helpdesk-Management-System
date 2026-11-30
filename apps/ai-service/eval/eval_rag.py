#!/usr/bin/env python3
"""
Measure KB retrieval quality.

  python eval/eval_rag.py                  # built-in fixture KB (eval/kb_fixture.json), offline
  python eval/eval_rag.py --source db      # your real published KB (needs DATABASE_URL);
                                           #   questions.json then must reference real article ids/titles

Reports, for the answerable questions: hit@1, hit@3 and MRR over ARTICLES (chunks are grouped
to their article first). For the unanswerable questions: how many were correctly rejected
(nothing scored >= KB_MIN_RELEVANCE). A threshold sweep shows the trade-off so you can tune
KB_MIN_RELEVANCE for your embedding model and content.

Exit code 1 if hit@3 < --min-hit3 (default 0.80) or rejection rate < --min-reject (default 0.80),
so it can gate CI.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import chromadb  # noqa: E402

import rag  # noqa: E402


def load_fixture() -> list[rag.Article]:
    data = json.load(open(os.path.join(HERE, "kb_fixture.json"), encoding="utf-8"))
    return [
        rag.Article(id=a["id"], title=a["title"], body=a["body"], category=a["category"],
                    tags=a["tags"], updated_at="fixture")
        for a in data["articles"]
    ]


async def load_db() -> list[rag.Article]:
    dsn = os.getenv("DATABASE_URL", "").replace("postgresql://", "postgres://")
    if not dsn:
        sys.exit("DATABASE_URL is required for --source db")
    return await rag.load_published_articles(dsn)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--source", choices=["fixture", "db"], default="fixture")
    ap.add_argument("--questions", default=os.path.join(HERE, "questions.json"))
    ap.add_argument("--k", type=int, default=3)
    ap.add_argument("--min-hit3", type=float, default=0.80)
    ap.add_argument("--min-reject", type=float, default=0.80)
    ap.add_argument("--verbose", "-v", action="store_true", help="print every miss")
    args = ap.parse_args()

    articles = load_fixture() if args.source == "fixture" else asyncio.run(load_db())
    store = rag.KBStore(chromadb.EphemeralClient(), name=f"eval_{os.urandom(3).hex()}")
    stats = store.reconcile(articles)
    print(f"KB: {stats['articles']} articles -> {store.chunk_count()} chunks | "
          f"embeddings: {rag.EMBEDDING_PROVIDER}/{rag.EMBEDDING_MODEL} | "
          f"chunk={rag.CHUNK_SIZE}/{rag.CHUNK_OVERLAP} | min_relevance={rag.KB_MIN_RELEVANCE}")

    qs = json.load(open(args.questions, encoding="utf-8"))
    hit1 = hit3 = 0
    rr = 0.0
    misses = []
    top_scores_answerable = []
    for q in qs["answerable"]:
        hits = store.search(q["question"], k=max(args.k, 5), min_relevance=None)
        ids = [h["id"] for h in hits]
        exp = q["expected_article"]
        top_scores_answerable.append(hits[0]["score"] if hits else 0.0)
        if exp in ids[:1]:
            hit1 += 1
        if exp in ids[:args.k]:
            hit3 += 1
        if exp in ids:
            rr += 1.0 / (ids.index(exp) + 1)
        if exp not in ids[:args.k]:
            misses.append((q["question"], exp, ids[:args.k]))
    n = len(qs["answerable"])

    top_scores_unans = []
    for q in qs["unanswerable"]:
        hits = store.search(q["question"], k=1, min_relevance=None)
        top_scores_unans.append((hits[0]["score"] if hits else 0.0, q["question"]))
    m = len(qs["unanswerable"])

    rejected = sum(1 for s, _ in top_scores_unans if s < rag.KB_MIN_RELEVANCE)
    answered_ok = sum(1 for s in top_scores_answerable if s >= rag.KB_MIN_RELEVANCE)

    print(f"\nAnswerable questions ({n}):")
    print(f"  hit@1 : {hit1}/{n} = {hit1/n:.0%}")
    print(f"  hit@{args.k} : {hit3}/{n} = {hit3/n:.0%}")
    print(f"  MRR   : {rr/n:.3f}")
    print(f"  passes relevance guard (would be answered): {answered_ok}/{n} = {answered_ok/n:.0%}")
    print(f"Unanswerable questions ({m}):")
    print(f"  correctly rejected (top score < {rag.KB_MIN_RELEVANCE}): {rejected}/{m} = {rejected/m:.0%}")
    if args.verbose or misses:
        for qtext, exp, got in misses:
            print(f"  MISS: {qtext!r} expected={exp} got={got}")
    if args.verbose:
        for s, qtext in sorted(top_scores_unans, reverse=True):
            print(f"  unanswerable top score {s:.2f}: {qtext}")

    print("\nThreshold sweep  (answered = answerable Qs above threshold | rejected = unanswerable Qs below it)")
    for t in (0.20, 0.25, 0.30, 0.35, 0.40, 0.45, 0.50, 0.60):
        a = sum(1 for s in top_scores_answerable if s >= t)
        r = sum(1 for s, _ in top_scores_unans if s < t)
        print(f"  {t:.2f}: answered {a}/{n}  rejected {r}/{m}")

    ok = hit3 / n >= args.min_hit3 and rejected / m >= args.min_reject
    print("\nRESULT:", "PASS" if ok else "FAIL",
          f"(need hit@{args.k} >= {args.min_hit3:.0%} and rejection >= {args.min_reject:.0%})")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
