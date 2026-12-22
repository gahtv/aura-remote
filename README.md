<div align="center">

<img src="server/web/icon.svg" width="72" height="72" alt="Aura Remote icon">

# Aura Remote

**A phone-first browser remote for [Aura](https://github.com/gahtv/Aura), the Android TV Jellyfin music player.**

Open it in any browser on your LAN — Android, iOS, macOS, Windows — and control Aura like
Spotify Connect: the TV owns playback and keeps bitstreaming Dolby Atmos untouched, while your
phone reads its live state, browses the library, and sends it commands.

![Platform](https://img.shields.io/badge/PWA-Any%20Browser-e8a44c)
![Backend](https://img.shields.io/badge/Bridge-FastAPI%20%C2%B7%20Python%203.11%2B-3776ab)
![Theme](https://img.shields.io/badge/UI-Material%203%20Expressive-4285f4)
![Version](https://img.shields.io/badge/version-0.3.0-orange)
![License](https://img.shields.io/badge/license-MIT-lightgrey)
[![Crowdin](https://badges.crowdin.net/aura-music-player/localized.svg)](https://crowdin.com/project/aura-music-player)

![Aura Remote on desktop — Now Playing with word-synced lyrics](docs/images/desktop-now-playing.jpg)

[Features](#features) · [Getting started](#getting-started) · [Architecture](docs/ARCHITECTURE.md) ·
[Protocol](docs/PROTOCOL.md) · [Aura](https://github.com/gahtv/Aura)

</div>

---

## Why Aura Remote

- **Connect-style control.** The TV is the playback endpoint; the phone is a lightweight
  controller. Your browser never decodes audio or gets in the way of Atmos passthrough.
- **One browser tab, no app store.** Served straight from a small LAN bridge with no build step,
  no keypad pairing codes, and no ADB needed for everyday use. Install it to your home screen as
  a standalone web app over HTTPS.
- **Matches the TV.** Styled with Aura's Material 3 Expressive dark palette, with live two-way
  screen mirroring, synced karaoke lyrics, and ATMOS badges throughout the library.

## Features

### Connect-style playback and queue

- **Now Playing** — album artwork, track metadata, interactive seek bar, play/pause, next,
  previous, shuffle, and repeat. Commands are semantic intents, not synthetic key presses.
- **Live queue** — view the TV's active queue and current track index; tap any row to jump
  straight to it, or **Clear** to stop playback and empty it.
- **Optional auto-launch** — start Aura from the phone when it isn't running on the TV, or
  bring it to the front when it is idle behind another app (uses ADB when `ADB_SERIAL` is
  configured; everything else works without ADB).

| Now Playing (mobile) | Live queue (mobile) |
|:---:|:---:|
| <img src="docs/images/mobile-now-playing.jpg" width="260" alt="Now Playing on mobile"> | <img src="docs/images/mobile-queue.jpg" width="260" alt="Live queue on mobile"> |

### Two-way mirroring and D-pad

- **Live screen mirroring** — Aura publishes the screen it is showing and the remote draws its
  own phone-native version (album, artist, library tab, or Now Playing with lyrics). Navigation
  travels both ways, and re-applying the screen you are already on is a no-op so lists keep
  their scroll position.
- **Stay-put control tabs** — toggle **Mirror** from the top bar. The **Remote** and **Queue**
  tabs are exempt so you can steer the TV without being pulled back to its current screen.
- **In-app D-pad** — directional pad, Select, Back, Home, and Play/Pause dispatched inside Aura
  over its mirror link, with no ADB or USB debugging required.

| In-app D-pad (mobile) |
|:---:|
| <img src="docs/images/mobile-remote.jpg" width="260" alt="In-app D-pad remote on mobile"> |

### Synced lyrics

- **Karaoke word timing and duets** — toggle the **Lyrics** chip in Now Playing to follow the
  playhead. Parses line-synced LRC, word-timed (enhanced) LRC, Jellyfin word cues, and TTML
  from Jellyfin (including lyrics saved via Aura's **Find lyrics**). Word-timed lines fill in
  word by word, and singer markers (`v1:`/`v2:`, TTML agents) align second voices on the right
  and group lines in the center. Unsynced lyrics render as a plain list.
- **Mirrors the TV's lyrics view** — independent of the Mirror toggle, and lights up
  automatically when Aura switches to its lyrics screen.

| Word-synced lyrics (mobile) |
|:---:|
| <img src="docs/images/mobile-lyrics.jpg" width="260" alt="Word-synced karaoke lyrics on mobile"> |

### Browse your library

- **Five library tabs** — **Albums**, **Artists**, **Playlists**, **Tracks**, and **Recent**
  (Jellyfin play history, newest first — matching Aura's *Recently played* shelf), plus live
  search.
- **Rich detail sheets** — album pages with **Play album**, playlist pages with **Play** and
  **Shuffle** (preserving playlist order and skipping non-audio items), and artist pages with
  Jellyfin logos, banners (falling back to backdrops), bios (tap to expand), albums, and top
  tracks. Tracks without their own cover inherit their album art, and missing covers use a
  tonal placeholder.
- **Smart playlists** — with an Aura that has them, its own rule-based playlists appear in the
  **Playlists** tab of the linked TV and play exactly the tracks the sheet lists. Hidden
  otherwise.
- **Play from any row** — tapping a track in an album, artist, or playlist queues the rest of
  the list around your pick (up to 200 tracks per request).
- **ATMOS badges** — marks albums and tracks with an `eac3` stream carrying a `JOC` or
  `Dolby Atmos` profile, using the same rule as Aura. Cached for 24 hours per server and user.

| Library with ATMOS badges (desktop) | Album detail (desktop) |
|---|---|
| ![Albums grid with ATMOS badges on desktop](docs/images/desktop-library.jpg) | ![Album detail sheet with ATMOS badges on desktop](docs/images/desktop-album.jpg) |

| Library with ATMOS badges (mobile) |
|:---:|
| <img src="docs/images/mobile-library.jpg" width="260" alt="Albums grid with ATMOS badges on mobile"> |

### Multi-device picker and Cast fallback

- **Every Aura session and Cast target** — the top-bar device picker lists all active Aura
  sessions alongside discovered Cast devices, with emulator sessions labelled and down-ranked.
- **Smart routing** — the bridge's `AURA_LINK` TV is driven over the mirror link (recognized
  even when Jellyfin sits behind NAT or a reverse proxy). Any other Aura TV is controlled via
  Jellyfin's remote-control API (transport, seek, shuffle, repeat, and its Jellyfin queue; no
  D-pad or mirroring).
- **Cast fallback** — pick any Cast TV or speaker to play a track directly through the bridge
  with play/pause, stop, and seek. Automatically falls back to Cast when no Aura session is
  active.

### Languages

- **English and Italian** — picked from the browser's language, loaded from
  `server/web/i18n/*.json` with English fallback. Help translate Aura Remote into more
  languages on [Crowdin](https://crowdin.com/project/aura-music-player) — no pull request
  needed.

## Getting started

### Requirements

| | |
|---|---|
| TV app | [Aura](https://github.com/gahtv/Aura) `v0.2.0-alpha.3` or newer (developed against `v0.7.0-alpha.1`) for the mirror link; without it, Jellyfin remote control and Cast still work |
| Server | Jellyfin 10.9+ (tested on 10.10, 12.2, and 12.4), reachable from both the browser and the bridge |
| Host | Docker with Compose (or Python 3.11+) on a machine that can reach the TV on your LAN |
| Installable PWA | Optional HTTPS reverse proxy in front of both the bridge and Jellyfin |

### Quick start

```bash
git clone https://github.com/gahtv/aura-remote.git && cd aura-remote
cp .env.example .env          # fill in ALLOWED_SERVERS and AURA_LINK
cd server && docker compose up -d --build
```

Open `http://<bridge-host>:8100/` in your browser.

### Sign in and pair with your TV

1. **Sign in** with your Jellyfin server URL and username/password — or choose **Use Quick
   Connect** and approve the displayed code in Jellyfin on a signed-in device (profile →
   **Quick Connect**, within five minutes; requires Quick Connect enabled on the server).
2. **Pair with TV** — press **Pair with TV** in the Now Playing view. Aura displays an
   allow/deny prompt on the TV screen; approving it mints a pairing token that the bridge stores
   server-side from then on.

### Installing as an app

The manifest ships with SVG, PNG (`192x192`, `512x512`), and maskable icons for home-screen
installation. Browsers only offer app installation over HTTPS: place a reverse proxy with TLS
in front of the bridge, and use an HTTPS URL for Jellyfin as well (add it to `ALLOWED_SERVERS`)
since an HTTPS page cannot call a plain HTTP server.

## Configuration

All settings live in `.env` at the repository root — see [`.env.example`](.env.example).
Nothing is hardcoded, and each feature reports itself as unconfigured until set
(`GET /api/config` tells the UI what is available).

| Variable | Required | Meaning |
|---|---|---|
| `ALLOWED_SERVERS` | Yes | Comma-separated Jellyfin origins the bridge will authenticate against. |
| `DEFAULT_JELLYFIN_URL` | No | Prefilled in the sign-in form. |
| `AURA_LINK` | For Connect features | `<tv-ip>:8099` — Aura's LAN mirror link. |
| `ADB_SERIAL` | No | `<tv-ip>:5555` — only for launching Aura, or bringing it to the front from the idle card. With `AURA_LINK` set, it should be the same TV: the idle-card button shows only for the linked TV. |
| `STATIC_TARGETS` | No | Comma-separated Cast hosts to probe directly when mDNS multicast is filtered (bridged Docker). |
| `BRIDGE_PORT` | No | Host port for the UI and API (default `8100`). |
| `AURA_TOKEN_FILE` | No | Path to store the Aura pairing token (default `/data/aura_token`). |
| `AURA_TOKEN` | No | Static pairing token to use instead of `AURA_TOKEN_FILE` (skips pairing; not saved). |
| `AURA_OWNER_FILE` | No | Path to store which Jellyfin user paired the TV (default `/data/aura_owner`). Only that user sees Aura's smart playlists. |
| `AURA_OWNER` | No | Jellyfin user id that sees Aura's smart playlists when no pairing through the bridge recorded one, as with `AURA_TOKEN`. |
| `AURA_ACTIVITY` | No | Android activity started by `/api/launch` (default `com.hans.aura/.MainActivity`). |
| `SESSIONS_FILE` | No | Path to store bridge sessions (default `/data/sessions.json`). |

## Development

Run the bridge locally (Python 3.11+ required for `pychromecast` 14):

```bash
cd server
python3.12 -m venv .venv && ./.venv/bin/pip install -r requirements.txt
AURA_LINK=127.0.0.1:9099 ALLOWED_SERVERS=http://jellyfin.local:8096 ./.venv/bin/uvicorn app:app --port 8098
```

To iterate against an Android TV emulator, forward Aura's port to localhost:

```bash
adb -s emulator-5554 forward tcp:9099 tcp:8099
```

The UI in `server/web/` is plain HTML, CSS, and JavaScript with no build step, and
`server/docker-compose.yml` bind-mounts `server/web` read-only so edits are live immediately.

Run the test suites (Node 18+ for web tests, Python + dev requirements for bridge tests):

```bash
node --test tests/*.test.js
server/.venv/bin/python -m pip install -r server/requirements-dev.txt
server/.venv/bin/python -m pytest tests/
```

| Read next | |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | System diagram, file map, routing rules, security model, and Bridge API |
| [Mirror-link protocol](docs/PROTOCOL.md) | Contract between the bridge and Aura's port-8099 server |
| [Contributing](CONTRIBUTING.md) | Ground rules, testing, and keeping version stamps in sync |
| [AI usage](AI_USAGE.md) | How AI assistance was used to build and document this repository |

## Troubleshooting

| Symptom | Cause |
|---|---|
| `AURA_LINK is not configured` | `.env` has no `AURA_LINK` value. |
| `Aura mirror link unreachable` | Aura has not been opened since the TV started (or Android stopped it), or the build predates the mirror link. If the message includes `HTTP Error 401`, the TV no longer accepts the bridge's token — pair again. |
| `This remote isn't paired with the TV yet` | Press **Pair with TV**. Aura keeps a single token, so pairing another bridge with the same TV unpairs this one. |
| D-pad says it only reaches one TV | The selected Aura session is not the `AURA_LINK` TV; pick that TV or update `AURA_LINK`. |
| `bridge login required` | Session cookie expired, or `ALLOWED_SERVERS` does not match the Jellyfin URL you signed in with. |
| `the TV is showing an ADB authorization prompt` | First auto-launch; approve the prompt on the TV once and the key persists in `adb-keys/`. |
| Cast target missing | mDNS multicast is filtered; add the target's IP or hostname to `STATIC_TARGETS`. |
| Mirror shows an album you did not pick | Mirroring is two-way and Aura navigated there; turn **Mirror** off to browse independently. |

## Limitations

- **Trusted LAN / single-user** — built for one household on a trusted network; any active
  bridge session can control the paired TV.
- **One linked TV per bridge, one paired bridge per TV** — secondary Aura TVs fall back to
  Jellyfin remote control (no D-pad, mirroring, or exact queue jumps).
- **Cast plays one track at a time** — no Cast queue, and Cast plays are not reported back to
  Jellyfin so they do not appear under **Recent**.
- **TV-only lyric extras** — the remote renders the sung lines only. Aura's translation and
  romanization sub-lines, instrumental-break dots, song-part spacing, credits, and optional
  LRCLIB lookups stay on the TV. An LRC translation sharing its lead line's timestamp renders as
  a separate line, a blank LRC timestamp renders as an empty row, and an inline TTML `x-roman`
  span runs into its line's text.
- **Polling, not push** — state and queue poll every 2 seconds; word highlights run on a local
  clock between Jellyfin progress reports and can briefly drift after a seek on the TV.
- **Auto-launch requires ADB** — launching a stopped Aura process is the only remaining
  ADB-dependent feature.
- **No offline mode** — the PWA has no service worker.

## Translations

Translations for Aura Remote (and [Aura](https://github.com/gahtv/Aura)) are managed on
[Crowdin](https://crowdin.com/project/aura-music-player). To add a new language or improve an
existing translation, head to Crowdin — no pull request needed.

## AI usage

Aura Remote was built with substantial AI assistance under the author's direction and testing.
It works on the author's LAN and hardware, but has had no formal security review. Details in
[AI_USAGE.md](AI_USAGE.md).

## License

MIT — see [LICENSE](LICENSE).
