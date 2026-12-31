from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app import main, supabase_store
from app.config import Settings

REQUESTS = [
    ("GET", "/ask/quota?netid=testnetid", None),
    ("GET", "/ask/conversations?netid=testnetid", None),
    ("GET", "/ask/conversations/1/messages?netid=testnetid", None),
    ("POST", "/ask/stream", {"messages": [{"role": "user", "content": "hi"}]}),
]


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch):
    async def conversations(netid: str) -> list:
        return [{"netid": netid}]

    monkeypatch.setattr(supabase_store, "list_conversations", conversations)
    yield TestClient(main.app)
    main.app.dependency_overrides.clear()


def _use_token(token: str) -> None:
    main.app.dependency_overrides[main.get_settings] = lambda: Settings(gateway_api_token=token)


@pytest.mark.parametrize("method,url,body", REQUESTS)
def test_requires_the_token(client: TestClient, method: str, url: str, body: dict | None) -> None:
    _use_token("secret")
    for headers in ({}, {"Authorization": "Bearer wrong"}, {"Authorization": "secret"}):
        assert client.request(method, url, json=body, headers=headers).status_code == 401


@pytest.mark.parametrize("token", ["", "  "])
@pytest.mark.parametrize("method,url,body", REQUESTS)
def test_refuses_everyone_without_a_configured_token(
    client: TestClient, method: str, url: str, body: dict | None, token: str
) -> None:
    _use_token(token)
    for headers in ({}, {"Authorization": "Bearer "}, {"Authorization": "Bearer secret"}):
        assert client.request(method, url, json=body, headers=headers).status_code == 503


def test_serves_a_caller_holding_the_token(client: TestClient) -> None:
    _use_token("secret")
    response = client.get(
        "/ask/conversations?netid=testnetid", headers={"Authorization": "Bearer secret"}
    )
    assert response.status_code == 200
    assert response.json() == [{"netid": "testnetid"}]


def test_only_health_is_public(client: TestClient) -> None:
    _use_token("secret")
    assert client.get("/health").status_code == 200
    assert client.get("/docs").status_code == 404
    assert client.get("/openapi.json").status_code == 404
