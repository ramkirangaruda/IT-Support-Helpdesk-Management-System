"""Unit tests for KB chunking, sync reconcile, relevance guard and citations.

Uses an in-memory Chroma client with a tiny deterministic bag-of-words embedder, so the
tests run offline and fast. Run:  cd apps/ai-service && python -m pytest -q
"""
import hashlib
import math
import os
import sys

import chromadb
import pytest
from chromadb.api.types import EmbeddingFunction

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import rag  # noqa: E402


class BowEmbedder(EmbeddingFunction):
    """Hashing bag-of-words embedder: shared words → higher cosine similarity."""

    def __init__(self):
        pass

    def __call__(self, input):
        out = []
        for text in input:
            v = [0.0] * 256
            for w in rag.re.findall(r"[a-z]+", text.lower()):
                v[int(hashlib.md5(w.encode()).hexdigest(), 16) % 256] += 1.0
            n = math.sqrt(sum(x * x for x in v)) or 1.0
            out.append([x / n for x in v])
        return out

    @staticmethod
    def name():
        return "bow-test"

    def get_config(self):
        return {}

    @staticmethod
    def build_from_config(config):
        return BowEmbedder()


@pytest.fixture
def store():
    client = chromadb.EphemeralClient()
    name = f"t_{os.urandom(4).hex()}"
    return rag.KBStore(client, embedding_function=BowEmbedder(), name=name)


def art(id, title, body, updated="1"):
    return rag.Article(id=id, title=title, body=body, category="Network", tags=[], updated_at=updated)


def test_short_text_is_one_chunk():
    assert rag.chunk_text("hello world", size=100) == ["hello world"]
    assert rag.chunk_text("", size=100) == []


def test_long_text_chunks_respect_size_and_overlap():
    body = "\n\n".join(f"Paragraph {i}. " + ("word " * 60) for i in range(10))
    chunks = rag.chunk_text(body, size=400, overlap=80)
    assert len(chunks) > 3
    assert all(len(c) <= 400 for c in chunks)
    # overlap: consecutive chunks share some text
    assert any(chunks[i][-30:].split()[-1] in chunks[i + 1] for i in range(len(chunks) - 1))


def test_chunks_keep_article_id(store):
    long_body = "\n\n".join("VPN step %d: " % i + "configure the client carefully " * 20 for i in range(8))
    store.reconcile([art("a1", "VPN setup", long_body)])
    got = store.collection.get(include=["metadatas"])
    assert len(got["ids"]) > 1
    assert {m["article_id"] for m in got["metadatas"]} == {"a1"}
    assert store.article_count() == 1


def test_reconcile_deletes_unpublished_and_skips_unchanged(store):
    store.reconcile([art("a1", "VPN", "vpn client reconnect"), art("a2", "Printer", "printer jam fix")])
    assert store.article_count() == 2
    # a2 archived; a1 unchanged
    stats = store.reconcile([art("a1", "VPN", "vpn client reconnect")])
    assert stats["deleted_chunks"] == 1
    assert stats["unchanged_articles"] == 1
    assert stats["embedded_chunks"] == 0
    assert store.article_count() == 1
    # everything unpublished
    store.reconcile([])
    assert store.chunk_count() == 0


def test_reconcile_reembeds_changed_article_and_drops_extra_chunks(store):
    long_body = "\n\n".join("para %d " % i + "lorem ipsum dolor " * 40 for i in range(6))
    store.reconcile([art("a1", "Long", long_body, updated="1")])
    assert store.chunk_count() > 1
    store.reconcile([art("a1", "Long", "now short", updated="2")])
    assert store.chunk_count() == 1


def test_search_groups_by_article_and_applies_min_relevance(store):
    store.reconcile([
        art("vpn", "VPN disconnects", "If the vpn keeps disconnecting reinstall the vpn client and reconnect"),
        art("pw", "Password reset", "To reset your password open the self service password portal"),
    ])
    hits = store.search("vpn keeps disconnecting", k=3, min_relevance=0.2)
    assert hits and hits[0]["id"] == "vpn"
    assert len({h["id"] for h in hits}) == len(hits)
    assert store.search("banana smoothie recipe", k=3, min_relevance=0.2) == []


def test_format_citations_footer_and_strips_invented_refs():
    refs = {"KB1": {"id": "a1", "title": "VPN disconnects"}}
    reply, sources = rag.format_citations("Reinstall the client [KB1]. Also see [KB7].", refs)
    assert sources == [{"ref": "KB1", "id": "a1", "title": "VPN disconnects"}]
    assert "[KB7]" not in reply
    assert reply.endswith("Sources:\n[KB1] VPN disconnects")


def test_collection_name_is_valid_and_model_specific():
    a = rag.collection_name("default", "all-MiniLM-L6-v2")
    b = rag.collection_name("openai", "text-embedding-3-small")
    assert a != b
    assert rag.re.fullmatch(r"[a-z0-9][a-z0-9_-]{1,58}[a-z0-9]", a)
