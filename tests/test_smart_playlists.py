import io
import json

import httpx
import pytest

from server import app as bridge


pytestmark = pytest.mark.anyio

PLAYLISTS = {"playlists": [{"id": "smart:favorites", "name": "Favourites", "covers": []}]}


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def tv(monkeypatch, tmp_path):
    """A paired TV whose mirror link answers every request with its smart playlists."""
    requests = []

    def aura_request(path, method="GET", timeout=4.0):
        requests.append((method, path))
        if path.startswith("/pair/request"):
            return io.BytesIO(json.dumps({"token": "new-token", "device": "Living Room TV"}).encode())
        return io.BytesIO(json.dumps(PLAYLISTS).encode())

    monkeypatch.setattr(bridge, "_aura_request", aura_request)
    monkeypatch.setattr(bridge, "AURA_TOKEN_FILE", str(tmp_path / "aura_token"))
    monkeypatch.setattr(bridge, "AURA_OWNER_FILE", str(tmp_path / "aura_owner"))
    monkeypatch.setattr(bridge, "AURA_OWNER", "")
    monkeypatch.setattr(bridge, "_AURA_TOKEN", "old-token")
    monkeypatch.setattr(bridge, "_sessions", {
        "owner": {"created": bridge.time.time(), "userId": "u-owner"},
        "guest": {"created": bridge.time.time(), "userId": "u-guest"},
        "legacy": {"created": bridge.time.time()},
    })
    return requests


def client(sid):
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=bridge.app), base_url="http://test", cookies={"aura_remote": sid},
    )


async def test_only_the_account_that_paired_the_tv_gets_its_smart_playlists(tv):
    async with client("owner") as owner:
        assert (await owner.post("/api/aura/pair", json={"name": "Phone"})).status_code == 200
        response = await owner.get("/api/aura/smart-playlists")
        assert response.status_code == 200
        assert response.json() == PLAYLISTS
        assert (await owner.get("/api/aura/smart-playlists", params={"id": "smart:favorites"})).status_code == 200

    asked = len(tv)
    for sid in ("guest", "legacy"):
        async with client(sid) as other:
            assert (await other.get("/api/aura/smart-playlists")).status_code == 403
            assert (await other.get("/api/aura/smart-playlists", params={"id": "smart:favorites"})).status_code == 403
    # The TV is not even asked on their behalf.
    assert len(tv) == asked


async def test_a_token_paired_before_owners_were_recorded_serves_no_one(tv):
    async with client("owner") as owner:
        assert (await owner.get("/api/aura/smart-playlists")).status_code == 403
    assert tv == []


async def test_an_owner_does_not_carry_over_to_another_token(tv, monkeypatch):
    async with client("owner") as owner:
        await owner.post("/api/aura/pair", json={"name": "Phone"})
        monkeypatch.setattr(bridge, "_AURA_TOKEN", "static-token")
        assert (await owner.get("/api/aura/smart-playlists")).status_code == 403

        # A static AURA_TOKEN is never paired through the bridge: AURA_OWNER names its account.
        monkeypatch.setattr(bridge, "AURA_OWNER", "u-owner")
        assert (await owner.get("/api/aura/smart-playlists")).status_code == 200
    async with client("guest") as guest:
        assert (await guest.get("/api/aura/smart-playlists")).status_code == 403


async def test_bridge_login_records_the_jellyfin_user_id(monkeypatch, tmp_path):
    monkeypatch.setattr(bridge, "ALLOWED_SERVERS", ["http://jf"])
    monkeypatch.setattr(bridge, "SESSIONS_FILE", str(tmp_path / "sessions.json"))
    monkeypatch.setattr(bridge, "_sessions", {})
    monkeypatch.setattr(bridge, "_jellyfin_me", lambda server, token: {"Id": "u-owner", "Name": "Marco"})
    async with client("") as anonymous:
        response = await anonymous.post("/api/session/login", json={"server": "http://jf", "token": "t"})
    assert response.status_code == 200
    assert [s["userId"] for s in bridge._sessions.values()] == ["u-owner"]
