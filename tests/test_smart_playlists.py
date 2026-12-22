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

    def aura_request(path, method="GET", timeout=4.0, token=None):
        requests.append((method, path))
        if path.startswith("/pair/request"):
            return io.BytesIO(json.dumps({"token": "new-token", "device": "Living Room TV"}).encode())
        return io.BytesIO(json.dumps(PLAYLISTS).encode())

    monkeypatch.setattr(bridge, "_aura_request", aura_request)
    monkeypatch.setattr(bridge, "AURA_TOKEN_FILE", str(tmp_path / "aura_token"))
    monkeypatch.setattr(bridge, "AURA_OWNER_FILE", str(tmp_path / "aura_owner"))
    monkeypatch.setattr(bridge, "AURA_OWNER", "")
    monkeypatch.setattr(bridge, "_AURA_TOKEN", "old-token")
    monkeypatch.setattr(bridge, "_AURA_OWNER_RECORD", None)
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
    assert tv[-2:] == [("GET", "/smart-playlists"), ("GET", "/smart-playlists?id=smart%3Afavorites")]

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

    def aura_request(path, method="GET", timeout=4.0, token=None):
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
    monkeypatch.setattr(bridge, "_AURA_OWNER_RECORD", None)
    bridge._set_pairing("t", "u")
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


async def test_smart_playlist_requests_carry_the_token_their_owner_was_checked_against(tv, monkeypatch):
    sent = []

    def aura_request(path, method="GET", timeout=4.0, token=None):
        sent.append(token)
        if path.startswith("/pair/request"):
            return io.BytesIO(json.dumps({"token": "new-token"}).encode())
        return io.BytesIO(json.dumps(PLAYLISTS).encode())

    monkeypatch.setattr(bridge, "_aura_request", aura_request)
    async with client("owner") as owner:
        await owner.post("/api/aura/pair", json={"name": "Phone"})

        # Another account pairs right after the owner check passed, before Aura is asked.
        session_user_id = bridge._session_user_id

        def checked_then_repaired(request):
            user = session_user_id(request)
            bridge._set_pairing("guest-token", "u-guest")
            return user

        monkeypatch.setattr(bridge, "_session_user_id", checked_then_repaired)
        assert (await owner.get("/api/aura/smart-playlists")).status_code == 200
    assert bridge._AURA_TOKEN == "guest-token"
    # The owner's request went out with the token it was checked against, not the guest's.
    assert sent[-1] == "new-token"


@pytest.mark.parametrize(
    ("aura_status", "id", "status", "body"),
    [
        (404, None, 200, {"playlists": []}),  # an Aura without smart playlists
        (404, "smart:gone", 404, {"detail": "unknown playlist"}),
        (401, None, 401, {"detail": "pairing required"}),
        (401, "smart:favorites", 401, {"detail": "pairing required"}),
        (503, None, 503, {"detail": "Aura's library index is not ready"}),
        (500, None, 502, {"detail": "Aura returned 500"}),
    ],
)
async def test_aura_errors_map_to_bridge_answers(tv, monkeypatch, aura_status, id, status, body):
    def aura_request(path, method="GET", timeout=4.0, token=None):
        if path.startswith("/pair/request"):
            return io.BytesIO(json.dumps({"token": "new-token"}).encode())
        raise bridge.urllib.error.HTTPError(path, aura_status, "error", {}, io.BytesIO(b""))

    monkeypatch.setattr(bridge, "_aura_request", aura_request)
    async with client("owner") as owner:
        await owner.post("/api/aura/pair", json={"name": "Phone"})
        response = await owner.get("/api/aura/smart-playlists", params={"id": id} if id else None)
    assert response.status_code == status
    assert response.json() == body


async def test_an_unreachable_tv_is_a_503(tv, monkeypatch):
    def aura_request(path, method="GET", timeout=4.0, token=None):
        if path.startswith("/pair/request"):
            return io.BytesIO(json.dumps({"token": "new-token"}).encode())
        raise OSError("no route to host")

    monkeypatch.setattr(bridge, "_aura_request", aura_request)
    async with client("owner") as owner:
        await owner.post("/api/aura/pair", json={"name": "Phone"})
        assert (await owner.get("/api/aura/smart-playlists")).status_code == 503


async def test_a_lost_owner_write_never_falls_back_to_aura_owner(tv, monkeypatch, tmp_path, caplog):
    """AURA_OWNER names an unrecorded token's account: a pairing whose owner was lost must not become one."""
    monkeypatch.setattr(bridge, "AURA_OWNER", "u-guest")
    (tmp_path / "aura_token").write_text("old-token")
    (tmp_path / "blocked").write_text("")
    monkeypatch.setattr(bridge, "AURA_OWNER_FILE", str(tmp_path / "blocked" / "aura_owner"))
    async with client("owner") as owner:
        with caplog.at_level(logging.WARNING, logger="aura_remote"):
            assert (await owner.post("/api/aura/pair", json={"name": "Phone"})).status_code == 200
        assert "could not save the pairing owner" in caplog.text
        # The owner is known in memory: the write failure changes nothing now...
        assert (await owner.get("/api/aura/smart-playlists")).status_code == 200
    async with client("guest") as guest:
        assert (await guest.get("/api/aura/smart-playlists")).status_code == 403
    # ...and the new token is not saved without its owner, so a restart does
    # not hand it to AURA_OWNER: it finds the old token, which Aura refuses.
    assert (tmp_path / "aura_token").read_text() == "old-token"


async def test_the_owner_is_saved_before_the_token_and_read_from_memory(tv, monkeypatch, tmp_path):
    written = []
    write_private = bridge._write_private

    def record(path, text):
        written.append(path)
        write_private(path, text)

    monkeypatch.setattr(bridge, "_write_private", record)
    async with client("owner") as owner:
        await owner.post("/api/aura/pair", json={"name": "Phone"})
    assert written == [str(tmp_path / "aura_owner"), str(tmp_path / "aura_token")]

    # The files are not read back on each request: losing one does not move the pairing.
    (tmp_path / "aura_owner").unlink()
    assert bridge._aura_owner() == "u-owner"
    # The owner reloads from disk at start, bound to its token.
    (tmp_path / "aura_owner").write_text(json.dumps({"user": "u-owner", "token": bridge._token_digest("new-token")}))
    assert bridge._load_owner() == {"user": "u-owner", "token": bridge._token_digest("new-token")}


def test_an_unreadable_owner_file_is_logged(monkeypatch, tmp_path, caplog):
    monkeypatch.setattr(bridge, "AURA_OWNER_FILE", str(tmp_path / "aura_owner"))
    assert bridge._load_owner() is None  # never paired: nothing to say
    (tmp_path / "aura_owner").write_text("{not json")
    with caplog.at_level(logging.WARNING, logger="aura_remote"):
        assert bridge._load_owner() is None
    assert "could not read the pairing owner" in caplog.text
    caplog.clear()
    (tmp_path / "aura_owner").write_text(json.dumps({"user": ""}))
    with caplog.at_level(logging.WARNING, logger="aura_remote"):
        assert bridge._load_owner() is None
    assert "malformed pairing owner" in caplog.text
