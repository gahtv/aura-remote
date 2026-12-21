import httpx
import pytest

from server import app as bridge


pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.mark.parametrize("path", ["/", "/index.html", "/app.js", "/style.css", "/i18n/en.json"])
async def test_the_web_app_is_revalidated_on_every_load(path):
    transport = httpx.ASGITransport(app=bridge.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://bridge") as client:
        res = await client.get(path)
        assert res.status_code == 200
        assert res.headers["cache-control"] == "no-cache"
        # The ETag still saves the download: a revalidation answers 304.
        again = await client.get(path, headers={"If-None-Match": res.headers["etag"]})
        assert again.status_code == 304
        assert again.headers["cache-control"] == "no-cache"


async def test_api_responses_keep_their_own_headers():
    transport = httpx.ASGITransport(app=bridge.app)
    async with httpx.AsyncClient(transport=transport, base_url="http://bridge") as client:
        res = await client.get("/api/health")
        assert "cache-control" not in res.headers
