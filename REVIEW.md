# Review guidelines

Instructions for automated and human reviewers of Aura Remote (vanilla HTML/CSS/JS
PWA + Python FastAPI bridge). [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and
[docs/PROTOCOL.md](docs/PROTOCOL.md) explain the security model and wire contract.

Failure in this repo means leaking `X-Aura-Token` or Jellyfin credentials to browser
JS, mixing TV-backed account data across bridge users, leaving stale target state
after switching devices, or breaking plain-HTTP LAN compatibility. That is always
Important.

Trust only the diff and surrounding code, not commit messages:

- Every claim about behavior needs a file and line (`path:line`) as evidence.
- If a bug is part of a repeated pattern, say so, so every case gets fixed together.
- Skip lockfiles, translations synced by Crowdin, and anything `./scripts/check.sh`
  already checks.
- Style and naming are a Nit. Report five of those at most.

## How to verify

Run `./scripts/check.sh` (checks `BRIDGE_VERSION == VERSION`, `node --test tests/*.test.js`,
and `pytest tests/`). Behavior changes and bug fixes should include a Node or pytest test.

## Critical areas

### Bridge security & multi-user isolation (`server/app.py`)
- `X-Aura-Token` stays on the bridge (`/data/aura_token`, mode `0600`) and must never
  be returned to browser JS or logged.
- Every `/api/*` route except `/api/health`, `/api/config`, and `/api/session*` must
  require the `aura_remote` `HttpOnly` `SameSite=Strict` cookie.
- `/api/session/login` must verify tokens against Jellyfin `/Users/Me` on an
  `ALLOWED_SERVERS` origin and never persist or log the Jellyfin token.
- TV-backed account data (such as smart playlists) must enforce pairing-owner
  isolation across bridge users, serialize pairing-owner writes, and reject legacy
  cookies lacking `userId` from ownerless pairing.
- When creating parent directories for env-configured paths, guard `os.path.dirname(path) or "."`.

### Target-switch & pairing transitions (`server/web/app.js`)
- `clearTargetView()`, `selectTarget()`, `refreshTargets()`, and idle `renderNowPlaying()`
  must cancel pending debounce timers, clear target-scoped state (`volume`, `smart`,
  `smartLinked`, `queue`), and re-render idle controls before early-returning.
- Refresh TV-dependent views after `pairWithTv()` and late TV-link recognition.
- Wrap `api()` mutations in error handling (`try/catch` or `.catch`) so failures
  surface to the user.

### Vanilla JS, protocol & phone UX (`server/web/`)
- Keep `server/web/` build-free and keep `routing.js` / `lyrics.js` as UMD IIFEs that
  work in both browser and Node.
- Never require secure-context-only Web APIs (plain HTTP on LAN must keep working).
- Mirror-link changes must update `docs/PROTOCOL.md` and stay backwards-compatible
  with older Aura releases.
- Wrap new UI text in `tr(...)` and update `server/web/i18n/en.json` (`Object.hasOwn`
  lookups, consistent `[translate="no"]` skips).
- Never add in-app Jellyfin/Cast volume controls (AVR owns volume for Atmos; only
  explicit Aura HA receiver volume bridge controls are allowed).

## Low priority / skip

- Plain HTTP on LAN and missing `Secure` cookie flag are intentional by default.
- Deliberate NAT multi-TV safety rejection in `routing.js` is intentional.
- Missing non-English translations on English feature PRs are synced later via Crowdin.
- Retained deprecated ADB routes (`/api/key`, `/api/screen`, `/api/device`, `/api/tvstate`)
  are intentional for backwards compatibility.
