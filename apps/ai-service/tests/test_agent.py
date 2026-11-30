"""/agent/step: tool calls are passed back to the API, never executed here."""
import importlib
import os
import sys

import pytest
from langchain_core.messages import AIMessage, ToolMessage

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

H = {"X-Internal-Token": "s3cret"}


class FakeLLM:
    def __init__(self, response):
        self.response = response
        self.seen = None
        self.bound = None

    def bind_tools(self, tools):
        self.bound = tools
        return self

    async def ainvoke(self, messages):
        self.seen = messages
        return self.response


@pytest.fixture
def mod(tmp_path, monkeypatch):
    monkeypatch.setenv("AI_SERVICE_TOKEN", "s3cret")
    monkeypatch.setenv("LLM_API_KEY", "test-key")
    monkeypatch.setenv("DATABASE_URL", "")
    monkeypatch.setenv("CHROMA_PATH", str(tmp_path / "chroma"))
    import main
    importlib.reload(main)
    return main


def client_for(main):
    from fastapi.testclient import TestClient
    return TestClient(main.app)


def test_returns_tool_calls_and_drops_unknown_tools(mod, monkeypatch):
    fake = FakeLLM(AIMessage(content="", tool_calls=[
        {"id": "c1", "name": "search_kb", "args": {"query": "vpn"}},
        {"id": "c2", "name": "delete_everything", "args": {}},
    ]))
    monkeypatch.setattr(mod, "_make_llm", lambda temperature=0.2: fake)
    with client_for(mod) as c:
        r = c.post("/agent/step", headers=H, json={
            "session_id": "s", "messages": [{"role": "user", "content": "vpn broken"}],
        })
    body = r.json()
    assert body["type"] == "tool_calls"
    assert [t["name"] for t in body["tool_calls"]] == ["search_kb"]
    assert fake.bound is not None


def test_transcript_with_tool_results_is_replayed(mod, monkeypatch):
    fake = FakeLLM(AIMessage(content="Reinstall the client [KB1]."))
    monkeypatch.setattr(mod, "_make_llm", lambda temperature=0.2: fake)
    with client_for(mod) as c:
        r = c.post("/agent/step", headers=H, json={
            "session_id": "s",
            "user": {"name": "Asha", "roles": ["EMPLOYEE"]},
            "messages": [
                {"role": "user", "content": "vpn broken"},
                {"role": "assistant", "content": "", "tool_calls": [{"id": "c1", "name": "search_kb", "args": {"query": "vpn"}}]},
                {"role": "tool", "tool_call_id": "c1", "content": "{\"results\": []}"},
            ],
        })
    assert r.json() == {"type": "final", "reply": "Reinstall the client [KB1].", "tool_calls": []}
    assert isinstance(fake.seen[-1], ToolMessage)
    assert "Asha" in fake.seen[0].content


def test_no_tools_when_budget_spent(mod, monkeypatch):
    fake = FakeLLM(AIMessage(content="Here is what I found."))
    monkeypatch.setattr(mod, "_make_llm", lambda temperature=0.2: fake)
    with client_for(mod) as c:
        r = c.post("/agent/step", headers=H, json={
            "session_id": "s", "allow_tools": False,
            "messages": [{"role": "user", "content": "hi"}],
        })
    assert r.json()["type"] == "final"
    assert fake.bound is None
