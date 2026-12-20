import asyncio
import io
import json
import logging
import threading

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
    # A session from before user ids were recorded must sign in again.
    for sid, status in (("guest", 403), ("legacy", 401)):
        async with client(sid) as other:
            assert (await other.get("/api/aura/smart-playlists")).status_code == status
            assert (await other.get("/api/aura/smart-playlists", params={"id": "smart:favorites"})).status_code == status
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


async def test_a_legacy_session_cannot_pair_and_signs_in_again(tv, tmp_path):
    async with client("legacy") as legacy:
        assert (await legacy.post("/api/aura/pair", json={"name": "Phone"})).status_code == 401
        assert (await legacy.get("/api/session")).json() == {"authenticated": False}
    assert tv == []
    assert not (tmp_path / "aura_owner").exists()
    assert bridge._AURA_TOKEN == "old-token"


async def test_concurrent_pairings_keep_the_token_aura_accepts_with_its_owner(tv, monkeypatch, tmp_path):
    """The first request's answer arrives after the second one asked: it must not win."""
    issued = []
    second_asked = threading.Event()

    def aura_request(path, method="GET", timeout=4.0):
        assert path.startswith("/pair/request")
        token = f"token-{len(issued) + 1}"
        issued.append(token)  # Aura keeps only the token of the latest Allow.
        if token == "token-1":
            # Without serialization the second request is answered meanwhile.
            second_asked.wait(timeout=0.5)
        else:
            second_asked.set()
        return io.BytesIO(json.dumps({"token": token, "device": "Living Room TV"}).encode())

    monkeypatch.setattr(bridge, "_aura_request", aura_request)

    async def pair(sid):
        async with client(sid) as c:
            return await c.post("/api/aura/pair", json={"name": sid})

    first = asyncio.create_task(pair("owner"))
    while not issued:
        await asyncio.sleep(0.01)
    second = asyncio.create_task(pair("guest"))
    assert [r.status_code for r in await asyncio.gather(first, second)] == [200, 200]

    current = issued[-1]
    assert bridge._AURA_TOKEN == current
    assert (tmp_path / "aura_token").read_text() == current
    owner = json.loads((tmp_path / "aura_owner").read_text())
    assert owner == {"user": "u-guest", "token": bridge._token_digest(current)}
    assert bridge._aura_owner() == "u-guest"


def test_the_owner_is_bound_to_the_token_it_is_given_and_never_empty(monkeypatch, tmp_path):
    monkeypatch.setattr(bridge, "AURA_OWNER_FILE", str(tmp_path / "aura_owner"))
    monkeypatch.setattr(bridge, "_AURA_TOKEN", "another-token")
    bridge._save_owner("u-owner", "paired-token")
    owner = json.loads((tmp_path / "aura_owner").read_text())
    assert owner == {"user": "u-owner", "token": bridge._token_digest("paired-token")}
    with pytest.raises(ValueError):
        bridge._save_owner("", "paired-token")
    assert json.loads((tmp_path / "aura_owner").read_text()) == owner


def test_state_files_named_without_a_directory_land_in_the_working_one(monkeypatch, tmp_path, caplog):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(bridge, "AURA_TOKEN_FILE", "aura_token")
    monkeypatch.setattr(bridge, "AURA_OWNER_FILE", "aura_owner")
    monkeypatch.setattr(bridge, "SESSIONS_FILE", "sessions.json")
    monkeypatch.setattr(bridge, "_sessions", {"s": {"created": 1, "userId": "u"}})
    monkeypatch.setattr(bridge, "_AURA_TOKEN", "")
    bridge._save_token("t")
    bridge._save_owner("u", "t")
    bridge._save_sessions()
    assert (tmp_path / "aura_token").read_text() == "t"
    assert bridge._aura_owner() == "u"
    assert json.loads((tmp_path / "sessions.json").read_text()) == {"s": {"created": 1, "userId": "u"}}
    assert sorted(p.name for p in tmp_path.iterdir()) == ["aura_owner", "aura_token", "sessions.json"]
    assert {oct(p.stat().st_mode & 0o777) for p in tmp_path.iterdir()} == {"0o600"}

    # A write that fails is logged, not swallowed.
    (tmp_path / "blocked").write_text("")
    monkeypatch.setattr(bridge, "AURA_OWNER_FILE", "blocked/aura_owner")
    with caplog.at_level(logging.WARNING, logger="aura_remote"):
        bridge._save_owner("u", "t")
    assert "blocked/aura_owner" in caplog.text
