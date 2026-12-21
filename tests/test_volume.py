from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

import httpx
import pytest

from server import app as bridge


pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def client(monkeypatch):
    monkeypatch.setattr(bridge, "_sessions", {"test": {"created": bridge.time.time()}})
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=bridge.app),
        base_url="http://test",
        cookies={"aura_remote": "test"},
    ) as client:
        yield client


class FakeAuraResponse:
    def read(self):
        return b""


def install_aura(monkeypatch, result=None):
    calls = []

    def fake_request(path, method="GET", timeout=4.0):
        calls.append((path, method))
        if isinstance(result, Exception):
            raise result
        return FakeAuraResponse()

    monkeypatch.setattr(bridge, "_aura_request", fake_request)
    return calls


@pytest.mark.parametrize(
    ("payload", "expected"),
    [
        ({"action": "volume_up"}, {"action": ["volume_up"]}),
        ({"action": "volume_down"}, {"action": ["volume_down"]}),
        (
            {"action": "volume_set", "level": 0.65},
            {"action": ["volume_set"], "level": ["0.65"]},
        ),
        (
            {"action": "volume_set", "percent": 75.0},
            {"action": ["volume_set"], "percent": ["75.0"]},
        ),
        (
            {"action": "volume_set", "level": 0.0},
            {"action": ["volume_set"], "level": ["0.0"]},
        ),
        ({"action": "volume_mute"}, {"action": ["volume_mute"]}),
        (
            {"action": "volume_mute", "muted": True},
            {"action": ["volume_mute"], "muted": ["true"]},
        ),
        (
            {"action": "volume_mute", "muted": False},
            {"action": ["volume_mute"], "muted": ["false"]},
        ),
        (
            {
                "action": "volume_up",
                "position": None,
                "index": None,
                "on": None,
                "mode": None,
                "level": None,
                "percent": None,
                "muted": None,
            },
            {"action": ["volume_up"]},
        ),
    ],
)
async def test_aura_control_volume_query_params(client, monkeypatch, payload, expected):
    calls = install_aura(monkeypatch)

    response = await client.post("/api/aura/control", json=payload)

    assert response.status_code == 200
    assert response.json() == {"ok": True}
    assert len(calls) == 1
    path, method = calls[0]
    assert method == "POST"
    split = urlsplit(path)
    assert split.path == "/control"
    assert parse_qs(split.query) == expected


@pytest.mark.parametrize(
    ("aura_status", "expected_status"),
    [(400, 400), (401, 401), (409, 409), (502, 502), (503, 502)],
)
async def test_aura_control_maps_aura_http_errors(
    client, monkeypatch, aura_status, expected_status
):
    error = HTTPError("http://tv:8099/control", aura_status, "error", {}, None)
    install_aura(monkeypatch, error)

    response = await client.post("/api/aura/control", json={"action": "volume_up"})

    assert response.status_code == expected_status
    assert response.json() == {"detail": f"Aura returned {aura_status}"}
