"""
TicketZilla AI Microservice
FastAPI + ChromaDB + LangChain (OpenAI-compatible)
Called internally by the NestJS API — never directly by the frontend.

Every endpoint except / and /health requires the shared secret header
`X-Internal-Token: $AI_SERVICE_TOKEN` (see _internal_auth below).
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import os
import re
from contextlib import asynccontextmanager
from typing import Any

import chromadb
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from dotenv import load_dotenv, find_dotenv
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage
from langchain_openai import ChatOpenAI
from pydantic import BaseModel, Field

load_dotenv(find_dotenv(usecwd=False))

import rag  # noqa: E402  (reads env at import time, so load .env first)

logging.basicConfig(level=logging.INFO)
log = logging.getLogger("ai-service")

# ─── Config ──────────────────────────────────────────────────────────────────

LLM_API_KEY  = os.getenv("LLM_API_KEY", "")
LLM_BASE_URL = os.getenv("LLM_BASE_URL", "https://api.openai.com/v1")
LLM_MODEL    = os.getenv("LLM_MODEL", "gpt-4o-mini")
DATABASE_URL = os.getenv("DATABASE_URL", "")
CHROMA_PATH  = os.getenv("CHROMA_PATH", "/tmp/chroma-ticketzilla")
KB_SYNC_MINUTES = int(os.getenv("KB_SYNC_MINUTES", "10"))
# Shared secret between the NestJS API and this service. When unset, requests are accepted
# (local dev only) and a warning is logged at startup; docker-compose.prod.yml requires it.
AI_SERVICE_TOKEN = os.getenv("AI_SERVICE_TOKEN", "")

# Convert postgres:// → postgresql:// if needed; asyncpg uses its own DSN format
_DB_DSN = DATABASE_URL.replace("postgresql://", "postgres://").replace(
    "postgres+asyncpg://", "postgres://"
)

# ─── ChromaDB ────────────────────────────────────────────────────────────────

chroma_client: chromadb.ClientAPI = chromadb.PersistentClient(path=CHROMA_PATH)
kb = rag.KBStore(chroma_client)
_sync_lock = asyncio.Lock()
_last_sync: dict[str, Any] = {}

# ─── LLM client ──────────────────────────────────────────────────────────────

def _make_llm(temperature: float = 0.2) -> ChatOpenAI:
    return ChatOpenAI(
        model=LLM_MODEL,
        temperature=temperature,
        openai_api_key=LLM_API_KEY,
        openai_api_base=LLM_BASE_URL,
    )

# ─── KB sync ─────────────────────────────────────────────────────────────────

async def sync_kb() -> None:
    """Reconcile ChromaDB with the PUBLISHED KB articles in Postgres.

    Adds/updates changed articles and DELETES chunks of articles that were archived,
    unpublished or deleted. If the DB read fails nothing is deleted.
    """
    if not _DB_DSN:
        log.warning("DATABASE_URL not set — skipping KB sync")
        return
    async with _sync_lock:
        try:
            articles = await rag.load_published_articles(_DB_DSN)
        except Exception as exc:
            log.error("KB sync failed reading Postgres (index left unchanged): %s", exc)
            return
        try:
            stats = await asyncio.to_thread(kb.reconcile, articles)
            _last_sync.clear()
            _last_sync.update(stats)
            log.info("KB sync: %s", stats)
        except Exception as exc:
            log.error("KB sync failed writing ChromaDB: %s", exc)


# ─── Lifespan (startup / shutdown) ───────────────────────────────────────────

scheduler = AsyncIOScheduler()

@asynccontextmanager
async def lifespan(_app: FastAPI):
    if not AI_SERVICE_TOKEN:
        log.warning(
            "AI_SERVICE_TOKEN is not set — internal endpoints are UNAUTHENTICATED. "
            "Set the same AI_SERVICE_TOKEN for the API and the AI service outside local dev."
        )
    log.info(
        "Embeddings: provider=%s model=%s collection=%s",
        rag.EMBEDDING_PROVIDER, rag.EMBEDDING_MODEL, kb.name,
    )
    await sync_kb()
    scheduler.add_job(sync_kb, "interval", minutes=KB_SYNC_MINUTES, id="kb_sync")
    scheduler.start()
    log.info("AI service started. KB sync scheduled every %d min.", KB_SYNC_MINUTES)
    yield
    scheduler.shutdown(wait=False)


# ─── App ─────────────────────────────────────────────────────────────────────

app = FastAPI(title="TicketZilla AI Service", version="2.0.0", lifespan=lifespan)

_PUBLIC_PATHS = {"/", "/health"}

@app.middleware("http")
async def _internal_auth(request: Request, call_next):
    if AI_SERVICE_TOKEN and request.url.path not in _PUBLIC_PATHS:
        supplied = request.headers.get("x-internal-token", "")
        if not hmac.compare_digest(supplied.encode(), AI_SERVICE_TOKEN.encode()):
            return JSONResponse(status_code=401, content={"detail": "invalid internal token"})
    return await call_next(request)


# ─── Pydantic models ─────────────────────────────────────────────────────────

class ClassifyRequest(BaseModel):
    message: str
    context: str | None = None

class ClassifyResponse(BaseModel):
    category: str
    priority: str
    confidence: float


class ChatMessage(BaseModel):
    role: str   # "user" | "assistant"
    content: str

class TicketDraft(BaseModel):
    subject: str
    description: str
    priority: str
    category: str

class ChatRequest(BaseModel):
    session_id: str
    message: str
    history: list[ChatMessage] = []

class KBRef(BaseModel):
    id: str
    title: str
    category: str
    score: float | None = None

class Source(BaseModel):
    ref: str
    id: str
    title: str

class ChatResponse(BaseModel):
    reply: str
    ticket_draft: TicketDraft | None = None
    deflected: bool = False
    kb_articles: list[KBRef] = []
    sources: list[Source] = []


class AgentAssistRequest(BaseModel):
    ticket_id: str
    ticket_summary: str
    comments: list[str] = []
    action: str  # "summarise" | "draft_reply" | "suggest_fix" | "draft_kb_article"

class AgentAssistResponse(BaseModel):
    result: str
    kb_sources: list[KBRef] = []


class KBSearchRequest(BaseModel):
    query: str
    k: int = Field(default=3, ge=1, le=10)

class KBSearchHit(BaseModel):
    id: str
    title: str
    category: str
    score: float
    excerpt: str

class KBSearchResponse(BaseModel):
    results: list[KBSearchHit]
    min_relevance: float


# ─── Helpers ─────────────────────────────────────────────────────────────────

CATEGORIES = [
    "Hardware", "Software", "Network", "Access & Accounts",
    "Email & Communication", "Other",
]
PRIORITIES = ["CRITICAL", "HIGH", "MEDIUM", "LOW"]

CLASSIFY_SYSTEM = f"""You are an IT help-desk ticket classifier.
Given a user message, respond with EXACTLY this JSON (no markdown fences):
{{
  "category": "<one of: {', '.join(CATEGORIES)}>",
  "priority": "<one of: {', '.join(PRIORITIES)}>",
  "confidence": <float 0.0-1.0>
}}

Priority guide:
- CRITICAL: complete outage, security breach, data loss
- HIGH: major feature broken, affects multiple users
- MEDIUM: degraded experience, workaround available
- LOW: cosmetic, question, minor inconvenience
"""

def _search_kb(query: str, n: int = 3, min_relevance: float | None = rag.KB_MIN_RELEVANCE) -> list[dict[str, Any]]:
    """Top-n relevant KB articles (best chunk each). Empty list = nothing relevant enough."""
    try:
        return kb.search(query, k=n, min_relevance=min_relevance)
    except Exception as exc:
        log.warning("ChromaDB search error: %s", exc)
        return []


def _kb_context_block(hits: list[dict[str, Any]], max_chars: int = 1500) -> tuple[str, dict[str, dict]]:
    """Numbered KB context ([KB1], [KB2]…) for the prompt + ref→article map for citations."""
    refs: dict[str, dict] = {}
    block = ""
    for i, h in enumerate(hits, start=1):
        ref = f"KB{i}"
        refs[ref] = h
        block += f"\n[{ref}] {h['title']} (category: {h['category'] or 'General'})\n{h['excerpt'][:max_chars]}\n"
    return block, refs


def _parse_json_from_llm(text: str) -> dict[str, Any]:
    """Extract JSON from LLM response, stripping markdown fences if present."""
    text = text.strip()
    text = re.sub(r"^```(?:json)?\s*", "", text)
    text = re.sub(r"\s*```$", "", text)
    return json.loads(text)


def _count_user_turns(history: list[ChatMessage]) -> int:
    return sum(1 for m in history if m.role == "user")


# ─── Endpoints ───────────────────────────────────────────────────────────────

@app.post("/sync-kb")
async def trigger_sync_kb() -> dict:
    """Manually trigger KB re-sync. Called by NestJS API on article publish/update/archive."""
    asyncio.create_task(sync_kb())  # fire-and-forget; returns immediately
    return {"status": "sync_started"}


@app.get("/health")
def health() -> dict:
    return {
        "status": "ok",
        "kb_articles_indexed": kb.article_count(),
        "kb_chunks_indexed": kb.chunk_count(),
        "embedding_provider": rag.EMBEDDING_PROVIDER,
        "embedding_model": rag.EMBEDDING_MODEL,
        "llm_configured": bool(LLM_API_KEY),
        "last_sync": _last_sync or None,
    }


@app.get("/")
def root() -> dict:
    return {"service": "ticketzilla-ai", "version": "2.0.0"}


@app.post("/kb/search", response_model=KBSearchResponse)
async def kb_search(req: KBSearchRequest) -> KBSearchResponse:
    """Relevance-filtered KB search. Used by the API's search_kb tool (chat agent + MCP)."""
    hits = await asyncio.to_thread(_search_kb, req.query, req.k)
    return KBSearchResponse(
        results=[
            KBSearchHit(id=h["id"], title=h["title"], category=h["category"],
                        score=h["score"], excerpt=h["excerpt"][:1500])
            for h in hits
        ],
        min_relevance=rag.KB_MIN_RELEVANCE,
    )


@app.post("/classify", response_model=ClassifyResponse)
async def classify(req: ClassifyRequest) -> ClassifyResponse:
    """Classify an IT support message into category + priority."""
    if not LLM_API_KEY:
        raise HTTPException(status_code=503, detail="LLM not configured")

    user_content = req.message
    if req.context:
        user_content = f"Context: {req.context}\n\nMessage: {req.message}"

    llm = _make_llm(temperature=0.0)
    try:
        response = await llm.ainvoke([
            SystemMessage(content=CLASSIFY_SYSTEM),
            HumanMessage(content=user_content),
        ])
        data = _parse_json_from_llm(response.content)
        category   = data.get("category", "Other")
        priority   = data.get("priority", "MEDIUM")
        confidence = float(data.get("confidence", 0.7))

        if category not in CATEGORIES:
            category = "Other"
        if priority not in PRIORITIES:
            priority = "MEDIUM"
        confidence = max(0.0, min(1.0, confidence))

        return ClassifyResponse(category=category, priority=priority, confidence=confidence)

    except Exception as exc:
        log.error("/classify LLM error: %s", exc)
        return ClassifyResponse(category="Other", priority="MEDIUM", confidence=0.0)


# ─── Legacy chat (CHAT_AGENT_ENABLED=false on the API, or agent unavailable) ─

CHAT_SYSTEM = """You are a helpful IT support assistant for TicketZilla.
Your goal is to resolve IT issues using the knowledge base.
Be concise, friendly, and technical.
If you cannot resolve the issue in 2 exchanges, or the user asks to raise a ticket, say:
"I'll create a support ticket for you so an agent can help."

NEVER invent, state, or confirm a ticket number (e.g. do not say "#Z123456" or "your ticket
number is ..."). The system creates the ticket and shows the real ticket ID to the user — you
must not claim a ticket has already been created or make up an ID.
"""

KB_FOUND_RULES = """
Answer from the knowledge-base articles below. Cite the article you used with its marker,
e.g. "Restart the VPN client [KB1]". Only cite markers listed below. If the articles don't
actually answer the question, say so instead of guessing.
"""

KB_NONE_RULES = """
No knowledge-base article is relevant to this question. Do NOT guess at company-specific
procedures, settings, URLs or policies. Say plainly that you don't have a documented answer,
ask one clarifying question if it would help, and offer to raise a support ticket.
Generic, safe troubleshooting (e.g. "restart the application") is fine if clearly labelled as general advice.
"""

@app.post("/chat", response_model=ChatResponse)
async def chat(req: ChatRequest) -> ChatResponse:
    """Conversational chat with KB-augmented context and auto ticket drafting."""

    kb_hits = await asyncio.to_thread(_search_kb, req.message, 3)
    top_similarity = kb_hits[0]["score"] if kb_hits else 0.0
    kb_refs = [KBRef(id=h["id"], title=h["title"], category=h["category"], score=h["score"]) for h in kb_hits]

    # High-confidence KB match → deflect immediately (no LLM needed, works with AI key unset)
    if kb_hits and top_similarity >= rag.KB_DEFLECT_THRESHOLD:
        best = kb_hits[0]
        reply = (
            f"I found an article that should help: **{best['title']}**\n\n"
            f"{best['excerpt'][:600].strip()}\n\n"
            f"Does this resolve your issue?\n\nSources:\n[KB1] {best['title']}"
        )
        return ChatResponse(
            reply=reply, deflected=True, kb_articles=kb_refs,
            sources=[Source(ref="KB1", id=best["id"], title=best["title"])],
        )

    if not LLM_API_KEY:
        return ChatResponse(
            reply="AI assistance is currently unavailable. Please submit a ticket and an agent will help you.",
            kb_articles=kb_refs,
        )

    kb_block, refs = _kb_context_block(kb_hits, max_chars=800)
    system = CHAT_SYSTEM + (KB_FOUND_RULES + "\n---\nKnowledge base:" + kb_block if kb_hits else KB_NONE_RULES)

    messages: list[Any] = [SystemMessage(content=system)]
    for hist_msg in req.history:
        if hist_msg.role == "user":
            messages.append(HumanMessage(content=hist_msg.content))
        else:
            messages.append(AIMessage(content=hist_msg.content))
    messages.append(HumanMessage(content=req.message))

    sources: list[dict] = []
    llm = _make_llm(temperature=0.3)
    try:
        response = await llm.ainvoke(messages)
        reply, sources = rag.format_citations(str(response.content).strip(), refs)
    except Exception as exc:
        log.error("/chat LLM error: %s", exc)
        reply = "I'm having trouble connecting to the AI service. Please try again or submit a ticket."

    # Ticket draft from the user's ORIGINAL issue (first message), not e.g. "yes create it".
    user_msgs = [h.content for h in req.history if h.role == "user"]
    issue_text = user_msgs[0] if user_msgs else req.message
    issue_desc = "\n".join(user_msgs + [req.message]) if user_msgs else req.message
    try:
        classification = await classify(ClassifyRequest(
            message=issue_text, context=f"Conversation so far: {issue_desc}",
        ))
        ticket_draft = TicketDraft(
            subject=issue_text[:120], description=issue_desc,
            priority=classification.priority, category=classification.category,
        )
    except Exception:
        ticket_draft = TicketDraft(
            subject=issue_text[:120], description=issue_desc, priority="MEDIUM", category="Other",
        )

    return ChatResponse(
        reply=reply,
        ticket_draft=ticket_draft,
        deflected=False,
        kb_articles=kb_refs,
        sources=[Source(**s) for s in sources],
    )


# ─── Agent assist (support staff) ────────────────────────────────────────────

AGENT_ASSIST_PROMPTS: dict[str, str] = {
    "summarise": (
        "Summarise this IT support ticket concisely in 2-3 sentences for an agent handover. "
        "Include the core issue, steps already taken, and current status."
    ),
    "draft_reply": (
        "Draft a professional, empathetic reply to the end user for this IT support ticket. "
        "If the KB articles contain a solution, include it. Keep it under 150 words."
    ),
    "suggest_fix": (
        "Suggest specific technical resolution steps for this IT ticket. "
        "Reference the KB articles if relevant, citing them like [KB1]. Number each step clearly."
    ),
    "draft_kb_article": (
        "Draft a knowledge base article based on this ticket's issue and resolution. "
        "Format: # Title\n\n## Problem\n...\n\n## Solution\n...\n\n## Steps\n1. ...\n"
        "Use plain language suitable for end users."
    ),
}

@app.post("/agent-assist", response_model=AgentAssistResponse)
async def agent_assist(req: AgentAssistRequest) -> AgentAssistResponse:
    """AI-powered agent assistance: summarise, draft reply, suggest fix, or draft KB article."""
    if req.action not in AGENT_ASSIST_PROMPTS:
        raise HTTPException(
            status_code=400,
            detail=f"Unknown action '{req.action}'. Valid: {list(AGENT_ASSIST_PROMPTS)}",
        )

    if not LLM_API_KEY:
        raise HTTPException(status_code=503, detail="LLM not configured")

    kb_hits = await asyncio.to_thread(_search_kb, req.ticket_summary, 3)
    kb_refs = [KBRef(id=h["id"], title=h["title"], category=h["category"], score=h["score"]) for h in kb_hits]

    comments_text = "\n".join(f"- {c}" for c in req.comments) if req.comments else "No comments yet."
    kb_block, refs = _kb_context_block(kb_hits, max_chars=800)
    kb_context = (
        "\n\nRelevant KB articles (cite as [KBn] if used):" + kb_block
        if kb_hits else "\n\nNo relevant KB article was found; don't invent company-specific procedures."
    )

    system_prompt = (
        f"You are an expert IT support assistant helping a support agent.\n"
        f"Task: {AGENT_ASSIST_PROMPTS[req.action]}"
        f"{kb_context}"
    )
    user_prompt = (
        f"Ticket #{req.ticket_id}\n\n"
        f"Summary: {req.ticket_summary}\n\n"
        f"Comment history:\n{comments_text}"
    )

    llm = _make_llm(temperature=0.4 if req.action == "draft_reply" else 0.2)
    try:
        response = await llm.ainvoke([
            SystemMessage(content=system_prompt),
            HumanMessage(content=user_prompt),
        ])
        result, _sources = rag.format_citations(str(response.content).strip(), refs)
    except Exception as exc:
        log.error("/agent-assist LLM error: %s", exc)
        raise HTTPException(status_code=503, detail="LLM request failed") from exc

    return AgentAssistResponse(result=result, kb_sources=kb_refs)


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8001, reload=True)
