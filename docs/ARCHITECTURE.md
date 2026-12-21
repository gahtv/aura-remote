# Aura Remote architecture

How Aura Remote is wired, how controls are routed, and the invariants that keep it working.
The [README](../README.md) is the feature tour; this document is for people changing the code
or integrating with the bridge.

**Stack:** Vanilla HTML / CSS / JS PWA (Material 3 Expressive dark theme, no build step) ·
FastAPI + Uvicorn (Python 3.11+) · `pychromecast` 14 · optional `adb` (auto-launch only).

## At a glance

```mermaid
flowchart LR
    subgraph Browser["Browser (PWA — server/web/)"]
        UI["index.html · style.css · expressive.css"]
        App["app.js (state, library, mirroring, queue)"]
        Route["routing.js (target routing)"]
        Lyr["lyrics.js (LRC / TTML / cues)"]
    end
    subgraph Bridge["Bridge (server/app.py — FastAPI)"]
        Auth["Session middleware (HttpOnly cookie)"]
        Proxy["Mirror proxy (/api/aura/*)"]
        Cast["Cast discovery + controller"]
        ADB["ADB launcher (/api/launch)"]
    end
    JF[("Jellyfin")]
    Aura["Aura on TV (:8099)"]
    CastDev[["Cast targets"]]

    App --> Route
    App --> Lyr
    App -- "REST (auth, library, Play On)" --> JF
    App -- "session cookie" --> Auth
    Auth --> Proxy
    Auth --> Cast
    Auth --> ADB
    Proxy -- "X-Aura-Token" --> Aura
    Auth -. "verify /Users/Me once" .-> JF
    Cast -- "mDNS + STATIC_TARGETS" --> CastDev
    ADB -. "am start (optional)" .-> Aura
```

**Contents:** [File map](#file-map) · [Control routing](#control-routing) ·
[Security model](#security-model) · [Bridge API](#bridge-api) ·
[Mirroring and state](#mirroring-and-state) · [Lyrics and clock](#lyrics-and-clock) ·
[Rules that keep it working](#rules-that-keep-it-working)

---

## File map

```
server/
  app.py                  FastAPI bridge: session auth, Aura mirror proxy, Cast discovery
                          and playback, optional ADB launch, static file serving for web/
  Dockerfile              python:3.12-slim + adb + pip requirements, listens on :8099
  docker-compose.yml      Publishes ${BRIDGE_PORT:-8100}:8099, mounts data/, adb-keys/, web/
  requirements.txt        pychromecast, fastapi, uvicorn, pillow
  requirements-dev.txt    requirements.txt + httpx + pytest
  web/
    index.html            Single-page layout: login, Now Playing, Library, Queue, Remote,
                          device picker sheet, album/artist/playlist detail sheet
    style.css             Base layout and responsive rules
    expressive.css        Aura's Material 3 Expressive colour, typography and shape tokens
    app.js                State store, Jellyfin REST client, Quick Connect, Atmos catalog,
                          two-way mirroring, queue/transport dispatch, detail sheets
    routing.js            Pure routing logic (window.AuraRouting / CommonJS for Node tests)
    lyrics.js             Pure lyric parsers and karaoke span builder (window.AuraLyrics / CJS)
    manifest.webmanifest  Installable PWA manifest (standalone, dark theme)
    icon.svg              Vector app mark
    icon-192.png          Home-screen / apple-touch icon
    icon-512.png          Installable PWA icon
    icon-maskable-512.png Adaptive maskable icon

tests/
  app.test.js             Node test suite loading server/web/*.js against a stub DOM
  lyrics.test.js          Unit tests for LRC, enhanced LRC, TTML, Jellyfin cues, karaoke spans
  routing.test.js         Unit tests for host canonicalization, NAT matching, route selection
  test_cast_discovery.py  Pytest suite for Cast mDNS + static discovery and caching
  test_smart_playlists.py Pytest suite for smart-playlist owner isolation and pairing persistence
  test_web_cache.py       Pytest: the PWA files are served with Cache-Control: no-cache
```

---

## Control routing

The browser talks to Jellyfin directly for sign-in and library browsing (Jellyfin sends
`Access-Control-Allow-Origin: *`). Everything a browser cannot do directly — the authenticated
Aura mirror link, Cast control, and optional ADB launch — goes through the bridge.

`server/web/routing.js` decides how every playback and navigation command is dispatched via
`routeFor(target, sessions, link)`:

| Route | When used | Capabilities |
|---|---|---|
| `link` | Selected target is the bridge's `AURA_LINK` TV | Mirror-link transport, seek, shuffle, repeat, live queue + exact index skip, two-way screen mirroring, in-app D-pad |
| `jellyfin` | Any other Aura session reported by Jellyfin `/Sessions` | Jellyfin remote-control API (transport, seek, shuffle, repeat, Jellyfin `NowPlayingQueue`); D-pad and mirroring disabled |
| `cast` | Any Cast target selected (or automatic fallback when no Aura session is found) | Single-track direct-play URL loaded via the bridge (`ApiKey` auth), play/pause, stop, seek; no queue |

### Recognizing the linked TV

A bridge is paired to one `AURA_LINK` TV, while Jellyfin `/Sessions` may list multiple Aura
instances. `isLinkedSession()` matches a session to `AURA_LINK` with these rules:

1. **Direct address match** — canonicalizes IPv4, IPv4-mapped IPv6 (`::ffff:…`), and full/short
   IPv6 addresses via `hostOf()`. Equal hosts always match.
2. **Different real IPs never match by name** — two distinct non-loopback IPs are two different
   TVs even if they share a `DeviceName`.
3. **Loopback and NAT/proxy fallback** — when `AURA_LINK` is loopback (for example an `adb
   forward` to an emulator) or when Jellyfin reports the same `RemoteEndPoint` for both this
   browser (`ownEndpoint`) and the TV (Jellyfin behind NAT or a reverse proxy), the session
   matches by `DeviceName` as long as no other session with a different `DeviceId` shares that
   name at the same address.

---

## Security model

Three credentials exist in the system, and none is shared with the wrong party:

1. **Jellyfin token** — stays in the browser's `localStorage` because the PWA queries Jellyfin
   directly. It is sent to the bridge *once* on sign-in (`/api/session/login`), verified against
   `GET /Users/Me` on an `ALLOWED_SERVERS` origin, and never stored by the bridge.
2. **Bridge session cookie (`aura_remote`)** — `HttpOnly`, `SameSite=Strict`, 30-day TTL,
   persisted server-side in `SESSIONS_FILE` (default `/data/sessions.json`, mode `0600`).
   Every `/api/*` route except `/api/health`, `/api/config`, and `/api/session*` requires a
   valid session cookie, and browser JavaScript cannot read it.
3. **Aura pairing token** — minted only when someone approves the on-TV prompt (`POST
   /api/aura/pair` → Aura's `POST /pair/request`). Persisted in Aura's app preferences and on
   the bridge in `AURA_TOKEN_FILE` (default `/data/aura_token`, mode `0600`). It never leaves
   the bridge, so browsers cannot read or replay it. The Jellyfin user who asked for the pairing
   is recorded with it in `AURA_OWNER_FILE` (default `/data/aura_owner`), or named by
   `AURA_OWNER`. Aura's smart playlists are built from the TV account's favorites and plays, and
   the mirror link does not say who is signed in on the TV, so only that user gets them. A token
   paired before owners were recorded serves them to no one until `AURA_OWNER` names the user or
   the TV is paired again (remove `AURA_TOKEN_FILE`). Pairings are saved one at a time, each
   token bound to the account that received it, and a bridge session from before user ids were
   recorded is refused, so the PWA renews it with its Jellyfin token. The bridge checks the owner
   from memory, where the token and its owner change together, and asks Aura with the very token
   it checked. On disk the owner is written first; if that write fails the new token stays in
   memory only, so a restart never pairs a token whose owner was lost with `AURA_OWNER` (it finds
   the previous token, which Aura refuses: pair again).

### Revoking access

- **Aura**: approving another bridge's pairing request replaces Aura's single stored token, so
  the previous bridge immediately receives `401`.
- **Bridge**: click **Sign out** in the top bar (calls `POST /api/session/logout` and clears
  local state; interrupted sign-outs are completed on next page load), or remove the entry from
  `/data/sessions.json`.

### Transport security caveat

Both the bridge and Aura's port-8099 mirror link speak plain HTTP on the LAN, so the session
cookie has no `Secure` flag by default. Put a TLS reverse proxy in front of the bridge if you
expose it outside a trusted LAN or want to install it as a PWA.

---

## Bridge API

All routes below except `/api/health`, `/api/config`, and `/api/session*` require the
`aura_remote` session cookie. FastAPI also serves interactive OpenAPI docs at `/docs`.

### Bridge health, config and sessions

| Method | Path | Body / Params | Purpose |
|---|---|---|---|
| `GET` | `/api/health` | — | Liveness check (`{ok, devices}`). |
| `GET` | `/api/config` | — | Public capabilities (`defaultServer`, `auraConfigured`, `adbConfigured`, `castTargets`). No secrets. |
| `POST` | `/api/session/login` | `{server, token}` | Verifies token via Jellyfin `/Users/Me` (origin must be in `ALLOWED_SERVERS`) and sets `aura_remote` cookie. |
| `GET` | `/api/session` | — | Returns `{authenticated, user?, since?}`. |
| `POST` | `/api/session/logout` | — | Deletes the server-side session and clears the cookie. |

### Aura mirror-link proxy

See [PROTOCOL.md](PROTOCOL.md) for Aura's port-8099 contract behind these endpoints.

| Method | Path | Body / Params | Purpose |
|---|---|---|---|
| `GET` | `/api/aura/paired` | — | Whether the bridge holds a pairing token, plus `AURA_LINK`. |
| `POST` | `/api/aura/pair` | `{name}` | Requests pairing on the TV; blocks up to 100 s while the 90 s TV prompt is open. |
| `GET` | `/api/aura/state` | — | Proxies Aura's screen, playback, lyrics-face, and queue snapshot. |
| `GET` | `/api/aura/smart-playlists` | `?id=` optional | Aura's own rule-based playlists; with `id`, the tracks of one. Empty with an Aura that has none. `403` for any user but the one who paired the TV. |
| `POST` | `/api/aura/control` | `{action, position?, index?, on?, mode?}` | Proxies semantic playback controls (`play`, `pause`, `playpause`, `next`, `prev`, `seek`, `skip`, `shuffle`, `repeat`). |
| `POST` | `/api/aura/navigate` | `{screen, itemId?}` | Moves Aura to a screen or item detail view. |
| `POST` | `/api/aura/input` | `{key}` | Dispatches in-app D-pad keys (`up`, `down`, `left`, `right`, `center` → `select`, `back`, `home`, `playpause`). |

### Cast fallback and ADB launch

| Method | Path | Body / Params | Purpose |
|---|---|---|---|
| `GET` | `/api/targets` | — | Cast targets from mDNS discovery + `STATIC_TARGETS` (60 s TTL cache, refreshed in a single background worker). |
| `POST` | `/api/load` | `{device, url, content_type?}` | Loads a direct-play URL onto a Cast target (default `audio/mp4`). |
| `POST` | `/api/transport` | `{device, action}` | Cast transport: `play`, `pause`, `playpause`, `stop`, `next`, `prev`. |
| `POST` | `/api/seek` | `{device, position_s}` | Seeks a Cast target to `position_s` seconds. |
| `POST` | `/api/volume` | `{device, level}` | Sets Cast volume `0.0–1.0` (API-only; intentionally absent from the UI to match Aura's AVR-owns-volume rule). |
| `GET` | `/api/status` | `?device=<name>` | Playback status for a Cast target. |
| `POST` | `/api/launch` | — | Wakes the TV and launches `AURA_ACTIVITY` over ADB (requires `ADB_SERIAL`). |

The bridge still retains deprecated ADB mirroring endpoints (`/api/key`, `/api/screen`,
`/api/device`, `/api/tvstate`) for legacy callers; the PWA does not use them, and they are
marked deprecated in `/docs`.

---

## Mirroring and state

- **2-second polling loop** (`POLL_MS = 2000`) refreshes Jellyfin sessions and, when the linked
  TV is active, Aura's `/api/aura/state`.
- **Two-way mirroring** compares a signature (`mirrorSig`) of the TV's reported screen and
  `itemId` so re-applying the screen the remote is already showing is a no-op and preserves
  scroll position. Each top-level view also saves and restores its own scroll offset.
- **Exempt tabs** — while the user is on the **Remote** or **Queue** tab, incoming TV screen
  changes do not pull the user away.
- **Stale-request guards** — async detail sheet loads (`detailRequest`), login/Quick Connect
  attempts, and sign-out epochs (`authEpoch`) ignore late responses from superseded requests.
  No bridge request leaves before the signed-in account's bridge login has set its cookie, so a
  cookie left by an earlier account whose sign-out did not reach the bridge is never used.
  Sign-out also closes the detail and device sheets.
- **Smart playlists and targets** — they are asked for only while the linked TV is the target;
  a remembered target that the picker has not found yet is not assumed to be the linked TV. A
  mirror `401` (the TV no longer accepts the pairing) drops them, and the first answer after it
  (paired again, maybe from another device) loads them again.
- **Queue cap** — playing from a track row or jumping in a long Jellyfin queue sends at most
  200 tracks per request, sliced around the tapped track so playback starts immediately.

---

## Lyrics and clock

`server/web/lyrics.js` mirrors Aura's lyric parsing for sung lines:

- **Inputs** — structured Jellyfin `/Audio/{id}/Lyrics` responses (with optional word `Cues`)
  or raw LRC / enhanced LRC (`<mm:ss.xx>` word tags) / TTML (`<p begin>`, `<span begin>`,
  `ttm:agent`).
- **Voices** — strips LRC singer prefixes (`v1:`, `v2:`, `m:`, `f:`, `d:`, `bg:`, combined
  markers) and reads TTML agents to classify lines as `primary`, `secondary`, or `group`.
- **Karaoke spans** — `karaokeSpans()` rebuilds sung/unsung runs while preserving the original
  line spacing (including languages without spaces between words).
- **Local playback clock** — `npClock` extrapolates playhead position smoothly between 2 s
  polls so word-by-word highlights animate without waiting for the next poll.

---

## Rules that keep it working

- **Keep `BRIDGE_VERSION` (`server/app.py`) and `VERSION` (`server/web/app.js`) in sync.**
  Both are sent in Jellyfin `Authorization` headers; a mismatch makes one remote appear as
  two devices in Jellyfin.
- **No build step in `server/web/`.** Keep `routing.js` and `lyrics.js` as UMD-style IIFEs
  that attach to `window` in the browser and export via `module.exports` in Node tests.
- **Plain-HTTP compatibility.** Never assume a secure context (`crypto.randomUUID`,
  Service Workers) is available — LAN HTTP deployments have none.
- **Never leak secrets to the browser.** The Aura pairing token stays on the bridge; Jellyfin
  credentials are never logged or persisted server-side.
- **No in-app volume control in the UI.** The receiver owns volume so Aura's Atmos bitstream
  stays untouched.
- **Authenticate Cast URLs with `ApiKey`.** Newer Jellyfin servers expect `ApiKey=<token>`
  rather than legacy `api_key`.
