"""HTTP-level tests: shared-secret auth and the no-LLM fallbacks."""
import os
import sys
import importlib

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("AI_SERVICE_TOKEN", "s3cret")
    monkeypatch.setenv("LLM_API_KEY", "")
    monkeypatch.setenv("DATABASE_URL", "")
    monkeypatch.setenv("CHROMA_PATH", str(tmp_path / "chroma"))
    import main
    importlib.reload(main)
    from fastapi.testclient import TestClient
    with TestClient(main.app) as c:
        yield c


def test_health_is_public(client):
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json()["embedding_model"]


def test_internal_endpoints_require_token(client):
    assert client.post("/kb/search", json={"query": "vpn"}).status_code == 401
    assert client.post("/kb/search", json={"query": "vpn"}, headers={"X-Internal-Token": "nope"}).status_code == 401
    ok = client.post("/kb/search", json={"query": "vpn"}, headers={"X-Internal-Token": "s3cret"})
    assert ok.status_code == 200
    assert ok.json()["results"] == []


def test_agent_step_503_without_llm_key(client):
    r = client.post(
        "/agent/step",
        json={"session_id": "s", "messages": [{"role": "user", "content": "hi"}]},
        headers={"X-Internal-Token": "s3cret"},
    )
    assert r.status_code == 503


def test_legacy_chat_without_llm_key_falls_back(client):
    r = client.post(
        "/chat",
        json={"session_id": "s", "message": "my vpn is broken", "history": []},
        headers={"X-Internal-Token": "s3cret"},
    )
    assert r.status_code == 200
    assert "unavailable" in r.json()["reply"]
