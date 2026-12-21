# The Aura mirror-link protocol

This is the contract between the Aura Remote bridge and the Aura TV app. It is implemented
server-side by Aura (`remote/MirrorServer.kt`, with screen names in `ui/nav/Destinations.kt`
and wiring in `ui/shell/MirrorWiring.kt` in the [Aura repo](https://github.com/gahtv/Aura))
and consumed here by [`server/app.py`](../server/app.py). See Aura's
[REMOTE-CONTROL.md](https://github.com/gahtv/Aura/blob/main/docs/REMOTE-CONTROL.md) for the
TV-side reference. Every Aura release since `v0.2.0-alpha.3` (current: `v0.7.0-alpha.1`) speaks
this protocol.

Aura starts listening on **0.0.0.0:8099** when `MainActivity.onCreate` calls
`MirrorServer.start()` and keeps listening for as long as the app's process lives, even if the
Activity is backgrounded. Before Aura is opened, or after Android stops its process, nothing
listens — that absence is how a client knows the app is not running. An open `/health` proves
only that the process is alive, not that Aura is visible, signed in, or has a bound player.

## Why a link at all

A browser can drive Jellyfin, but it cannot ask an Android app "which screen are you on?" or
"jump to index 7 in your active queue". The link answers both, and it is deliberately tiny: a
plain HTTP listener with five authenticated endpoints, a health check, and a pairing gate.
Parameters are passed as URL query strings, not JSON bodies.

## Endpoints

### `GET /state`

```json
{
  "deviceName": "Living Room TV",
  "screen": "nowplaying",
  "itemId": null,
  "title": null,
  "lyrics": true,
  "playing": true,
  "positionMs": 4193,
  "durationMs": 210000,
  "shuffle": false,
  "repeat": 0,
  "trackId": "…",
  "trackTitle": "Vanessa",
  "trackArtist": "…",
  "queueIndex": 0,
  "queue": [{ "id": "…", "title": "Vanessa", "artist": "…" }],
  "volume": {
    "enabled": true,
    "available": true,
    "connected": true,
    "entityId": "media_player.living_room_avr",
    "name": "Living Room AVR",
    "level": 0.42,
    "muted": false,
    "supportsSet": true,
    "supportsStep": true,
    "supportsMute": true
  }
}
```

- `screen` is one of `home`, `artists`, `albums`, `tracks`, `playlists`, `search`, `settings`,
  `nowplaying`, `queue`, `collection`, `artist`. Aura's genre screens publish as `albums` and
  have no separate remote route.
- `itemId` is set only for `collection` and `artist`. `title` is currently always `null`.
- With no player bound yet, `playing` is `false`, positions are `0`, and `track*` metadata may
  be `null`.
- `lyrics` is `true` when Now Playing is showing the lyrics face rather than artwork — this is
  what lets the remote mirror the lyrics view automatically when the TV switches to it.
- `repeat`: `0` none, `1` one, `2` all. `queue` is capped at 300 entries; `queueIndex` is the
  player's real index and can point past the returned list.
- `volume` is optional: older Aura builds omit it. It reports the Home Assistant receiver bridge's
  public state and never includes the Home Assistant access token or server URL. `enabled` says
  whether the bridge is configured; `available`/`connected` report the entity's reachability;
  `entityId` and `name` identify it; `level` is `0..1` (or `null`); `muted` is the mute state;
  `supportsSet`, `supportsStep` and `supportsMute` advertise which volume actions apply.

### `POST /navigate?screen=<name>&itemId=<id>`

Moves the TV. `screen` uses the same vocabulary as above (default `home`); `itemId` is required
for `collection`/`artist`, which Aura resolves from Jellyfin before opening. Root destinations
(library tabs, `search`, `settings`) replace the back stack; `nowplaying` and `queue` push onto
it. Always returns `204` to acknowledge enqueueing — an unknown screen or an item screen
without a valid `itemId` is ignored downstream.

### `POST /control?action=<action>[&params]`

Semantic playback commands — the Connect-style half. Actions:

| Action | Extra params | Effect |
|---|---|---|
| `play` / `pause` / `playpause` | — | Transport |
| `next` / `prev` | — | Track skip |
| `seek` | `position=<ms>` | Absolute seek |
| `skip` | `index=<n>` | Jump within the queue |
| `shuffle` | `on=true\|false` | Shuffle |
| `repeat` | `mode=0\|1\|2` | Repeat mode (off / one / all) |
| `volume_up` | — | Raise receiver volume by one step |
| `volume_down` | — | Lower receiver volume by one step |
| `volume_mute` | `muted=true\|false` (optional) | Set or toggle receiver mute |
| `volume_set` | `level=<0..1>` or `percent=<0..100>` | Set receiver volume (`percent` wins if both; clamped) |

Commands are posted onto Aura's main thread, so `204` means accepted, not yet applied. For
non-volume actions, a missing or invalid numeric parameter is accepted and ignored downstream,
and `400` is returned for an unknown action or when no player is bound yet. The Home Assistant
volume actions (`volume_up`, `volume_down`, `volume_mute`, `volume_set`) work without a bound
player and are forwarded to the configured receiver entity rather than applied in-app, preserving
Atmos passthrough; a missing or invalid `level`/`percent` returns `400`, as does an unknown action
(including an unknown `volume_*` action). A valid volume action when the Home Assistant bridge is
disabled or unconfigured returns `409 {"error":"ha_volume_disabled"}`. There is no mirror stop
action.

### `POST /input?key=<key>`

`up`, `down`, `left`, `right`, `select`, `back`, `playpause`, `home`. Aura dispatches these as
in-app Android `KeyEvent`s — no ADB, no USB debugging. `home` navigates to Aura's Home screen,
not the Android launcher, and does not require a bound Activity. Any other key, or no bound
Activity for the remaining keys, returns `400`. Accepted input returns `204`. The bridge's
`/api/aura/input` accepts `center` for the middle D-pad button and translates it to `select`.

### `POST /pair/request?name=<device name>`

Shows an on-TV consent prompt (including on the signed-out screen). Returns
`200 {"token": "...", "device": "..."}` when approved, or `403 {"error": "denied"}` if denied,
dismissed with BACK, or ignored for 90 seconds.

- Only `/health` and `/pair/request` are unauthenticated. Every other endpoint requires
  `X-Aura-Token: <token>` and returns `401 {"error": "unauthorized"}` otherwise (including
  before first pairing). Unknown authenticated paths return `404`.
- Aura stores **one shared token** in its private preferences, surviving restarts. Approving a
  new request replaces the token and invalidates older clients (`MirrorServer.unpair()` also
  clears it).
- Pair requests wait for consent on a bounded pool of HTTP workers, so other requests can still
  proceed while a prompt is open; pairing prompts themselves are serialized. Clients should use
  a pairing timeout longer than 90 seconds (the bridge uses 100 s). Incomplete requests drop
  after 2 seconds without input; at capacity (8 active and 16 queued connections), new
  connections are closed.

### `GET /health`

Returns `200 ok`, unauthenticated, for liveness checks.

## Client rules

- **Poll `/state` at 1–2 Hz.** State is a polled snapshot, not a push stream.
- **Pair once and store the token server-side.** The bridge keeps it in `/data/aura_token`
  (`0600`) and never forwards it to a browser.
- **Treat `401` as "not paired"** and re-run `/pair/request` rather than retrying blindly.
- **Do not send keystrokes for library actions.** Prefer `/navigate` + `/control`; `/input`
  exists for free-form D-pad use, and every press is a synthetic key inside the app.
- **Keep port 8099 on a trusted LAN.** The mirror link is plain HTTP with no interface filter;
  never expose it to the internet.
