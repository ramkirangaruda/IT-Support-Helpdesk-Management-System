"""
Knowledge-base retrieval for the TicketZilla AI service.

- Articles are split into overlapping chunks (paragraph-aware) so long articles are fully
  searchable; every chunk keeps its parent `article_id` in metadata.
- The embedding model is explicit and configurable (EMBEDDING_PROVIDER / EMBEDDING_MODEL).
  The Chroma collection name includes the model, so switching models never mixes vectors.
- Sync is a full reconcile: chunks of articles that are no longer PUBLISHED (archived,
  back to draft, deleted) are removed, and unchanged articles are not re-embedded.
- Search groups chunk hits by article and applies a minimum-relevance threshold, so callers
  can say "I don't know" instead of guessing from a weak match.

Scores are cosine SIMILARITY (1 - cosine distance): 1.0 = identical, ~0 = unrelated.
"""

from __future__ import annotations

import asyncio
import logging
import os
import re
from dataclasses import dataclass, field
from typing import Any, Callable

import chromadb

log = logging.getLogger("ai-service.rag")

# ─── Config ──────────────────────────────────────────────────────────────────

EMBEDDING_PROVIDER = os.getenv("EMBEDDING_PROVIDER", "default").strip().lower()
# For provider "default" this is Chroma's bundled ONNX MiniLM model (the only one it ships).
EMBEDDING_MODEL = os.getenv(
    "EMBEDDING_MODEL",
    "text-embedding-3-small" if EMBEDDING_PROVIDER == "openai" else "all-MiniLM-L6-v2",
).strip()
EMBEDDING_API_KEY = os.getenv("EMBEDDING_API_KEY") or os.getenv("LLM_API_KEY", "")
EMBEDDING_BASE_URL = os.getenv("EMBEDDING_BASE_URL") or os.getenv(
    "LLM_BASE_URL", "https://api.openai.com/v1"
)

CHUNK_SIZE = int(os.getenv("KB_CHUNK_SIZE", "1200"))        # characters
CHUNK_OVERLAP = int(os.getenv("KB_CHUNK_OVERLAP", "200"))   # characters
# Below this cosine similarity a KB hit is treated as "not relevant" (bot says it doesn't know).
KB_MIN_RELEVANCE = float(os.getenv("KB_MIN_RELEVANCE", "0.35"))
# Legacy chat path only: at/above this the article is returned directly without the LLM.
KB_DEFLECT_THRESHOLD = float(os.getenv("KB_DEFLECT_THRESHOLD", "0.60"))


def make_embedding_function(provider: str = EMBEDDING_PROVIDER, model: str = EMBEDDING_MODEL):
    from chromadb.utils import embedding_functions as ef

    if provider == "default":
        if model.lower() != "all-minilm-l6-v2":
            raise ValueError(
                "EMBEDDING_PROVIDER=default only supports EMBEDDING_MODEL=all-MiniLM-L6-v2"
            )
        return ef.DefaultEmbeddingFunction()
    if provider == "openai":
        if not EMBEDDING_API_KEY:
            raise ValueError("EMBEDDING_PROVIDER=openai needs EMBEDDING_API_KEY or LLM_API_KEY")
        return ef.OpenAIEmbeddingFunction(
            api_key=EMBEDDING_API_KEY, api_base=EMBEDDING_BASE_URL, model_name=model
        )
    if provider == "sentence-transformers":
        return ef.SentenceTransformerEmbeddingFunction(model_name=model)
    raise ValueError(f"Unknown EMBEDDING_PROVIDER '{provider}' (default|openai|sentence-transformers)")


def collection_name(provider: str = EMBEDDING_PROVIDER, model: str = EMBEDDING_MODEL) -> str:
    slug = re.sub(r"[^a-zA-Z0-9_-]+", "-", f"{provider}_{model}").strip("-_").lower()
    return f"kb_chunks_{slug}"[:60].rstrip("-_")


# ─── Chunking ────────────────────────────────────────────────────────────────

def chunk_text(text: str, size: int = CHUNK_SIZE, overlap: int = CHUNK_OVERLAP) -> list[str]:
    """Split text into ~size-char chunks on paragraph / sentence boundaries with overlap."""
    text = (text or "").strip()
    if len(text) <= size:
        return [text] if text else []

    # Break into paragraph units; split over-long paragraphs on sentences, then hard-wrap.
    units: list[str] = []
    for para in re.split(r"\n\s*\n", text):
        para = para.strip()
        if not para:
            continue
        if len(para) <= size:
            units.append(para)
            continue
        for sent in re.split(r"(?<=[.!?])\s+", para):
            while len(sent) > size:
                units.append(sent[:size])
                sent = sent[size - overlap:]
            if sent:
                units.append(sent)

    chunks: list[str] = []
    current = ""
    for unit in units:
        candidate = f"{current}\n\n{unit}" if current else unit
        if len(candidate) <= size:
            current = candidate
            continue
        if current:
            chunks.append(current)
            tail = current[-overlap:] if overlap else ""
            # start the overlap on a word boundary
            tail = tail[tail.find(" ") + 1:] if " " in tail else tail
            current = f"{tail}\n\n{unit}" if tail and len(tail) + len(unit) + 2 <= size else unit
        else:
            current = unit
    if current:
        chunks.append(current)
    return chunks


@dataclass
class Article:
    id: str
    title: str
    body: str
    category: str = ""
    tags: list[str] = field(default_factory=list)
    updated_at: str = ""


def article_chunks(a: Article) -> list[tuple[str, str, dict[str, Any]]]:
    """Return (chunk_id, document, metadata) for every chunk of an article."""
    header = f"Title: {a.title}\nCategory: {a.category or 'General'}\nTags: {', '.join(a.tags)}"
    pieces = chunk_text(a.body) or [""]
    out = []
    for i, piece in enumerate(pieces):
        out.append((
            f"{a.id}::{i}",
            f"{header}\n\n{piece}".strip(),
            {
                "article_id": a.id,
                "title": a.title,
                "category": a.category or "",
                "tags": ", ".join(a.tags),
                "updated_at": a.updated_at,
                "chunk_index": i,
                "chunk_count": len(pieces),
                "text": piece,
            },
        ))
    return out


# ─── Store ───────────────────────────────────────────────────────────────────

class KBStore:
    def __init__(
        self,
        client: chromadb.ClientAPI,
        embedding_function: Callable | None = None,
        name: str | None = None,
    ):
        self.client = client
        self.embedding_function = embedding_function or make_embedding_function()
        self.name = name or collection_name()
        self.collection = client.get_or_create_collection(
            name=self.name,
            embedding_function=self.embedding_function,
            metadata={
                "hnsw:space": "cosine",
                "embedding_provider": EMBEDDING_PROVIDER,
                "embedding_model": EMBEDDING_MODEL,
            },
        )
        self._lock = asyncio.Lock()

    # Count of distinct articles (not chunks)
    def article_count(self) -> int:
        got = self.collection.get(include=["metadatas"])
        return len({m.get("article_id") for m in got["metadatas"] or []})

    def chunk_count(self) -> int:
        return self.collection.count()

    def reconcile(self, articles: list[Article]) -> dict[str, int]:
        """Make the collection mirror exactly `articles` (the PUBLISHED set)."""
        existing = self.collection.get(include=["metadatas"])
        existing_by_article: dict[str, set[str]] = {}
        existing_version: dict[str, str] = {}
        for cid, meta in zip(existing["ids"], existing["metadatas"] or []):
            aid = (meta or {}).get("article_id", cid.split("::")[0])
            existing_by_article.setdefault(aid, set()).add(cid)
            existing_version[aid] = (meta or {}).get("updated_at", "")

        wanted_ids: set[str] = set()
        ids, docs, metas = [], [], []
        skipped = 0
        for a in articles:
            chunks = article_chunks(a)
            chunk_ids = {c[0] for c in chunks}
            wanted_ids |= chunk_ids
            unchanged = (
                a.id in existing_version
                and existing_version[a.id] == a.updated_at
                and existing_by_article.get(a.id) == chunk_ids
            )
            if unchanged:
                skipped += 1
                continue
            for cid, doc, meta in chunks:
                ids.append(cid)
                docs.append(doc)
                metas.append(meta)

        stale = [cid for cids in existing_by_article.values() for cid in cids if cid not in wanted_ids]
        if stale:
            self.collection.delete(ids=stale)
        if ids:
            self.collection.upsert(ids=ids, documents=docs, metadatas=metas)
        return {
            "articles": len(articles),
            "embedded_chunks": len(ids),
            "unchanged_articles": skipped,
            "deleted_chunks": len(stale),
        }

    def search(
        self,
        query: str,
        k: int = 3,
        min_relevance: float | None = KB_MIN_RELEVANCE,
    ) -> list[dict[str, Any]]:
        """Top-k ARTICLES for a query (best chunk per article), filtered by min_relevance."""
        total = self.collection.count()
        if not query.strip() or total == 0:
            return []
        n = min(total, max(k * 4, 10))
        res = self.collection.query(query_texts=[query], n_results=n)
        best: dict[str, dict[str, Any]] = {}
        for cid, doc, meta, dist in zip(
            res["ids"][0], res["documents"][0], res["metadatas"][0], res["distances"][0]
        ):
            meta = meta or {}
            aid = meta.get("article_id", cid.split("::")[0])
            score = round(1.0 - float(dist), 4)
            if aid not in best or score > best[aid]["score"]:
                best[aid] = {
                    "id": aid,
                    "title": meta.get("title", ""),
                    "category": meta.get("category", ""),
                    "score": score,
                    "chunk_index": meta.get("chunk_index", 0),
                    "excerpt": meta.get("text") or doc,
                    "document": doc,
                }
        hits = sorted(best.values(), key=lambda h: h["score"], reverse=True)
        if min_relevance is not None:
            hits = [h for h in hits if h["score"] >= min_relevance]
        return hits[:k]


# ─── Postgres loader ─────────────────────────────────────────────────────────

async def load_published_articles(dsn: str) -> list[Article]:
    import asyncpg

    conn = await asyncpg.connect(dsn)
    try:
        rows = await conn.fetch(
            """
            SELECT a.id, a.title, a.body, a.tags, a."updatedAt",
                   c.name AS category_name
            FROM "KBArticle" a
            LEFT JOIN "Category" c ON c.id = a."categoryId"
            WHERE a.status = 'PUBLISHED'
            """
        )
    finally:
        await conn.close()
    return [
        Article(
            id=r["id"],
            title=r["title"],
            body=r["body"] or "",
            category=r["category_name"] or "",
            tags=list(r["tags"] or []),
            updated_at=str(r["updatedAt"]),
        )
        for r in rows
    ]


def format_citations(reply: str, refs: dict[str, dict[str, Any]]) -> tuple[str, list[dict[str, Any]]]:
    """Find [KBn] markers in reply; append a Sources footer for the ones that exist."""
    cited: list[str] = []
    for m in re.finditer(r"\[(KB\d+)\]", reply):
        if m.group(1) in refs and m.group(1) not in cited:
            cited.append(m.group(1))
    # Drop any marker the model invented that doesn't map to a real article
    reply = re.sub(r"\s?\[(KB\d+)\]", lambda m: m.group(0) if m.group(1) in refs else "", reply)
    sources = [{"ref": r, "id": refs[r]["id"], "title": refs[r]["title"]} for r in cited]
    if sources:
        reply = reply.rstrip() + "\n\nSources:\n" + "\n".join(
            f"[{s['ref']}] {s['title']}" for s in sources
        )
    return reply, sources
