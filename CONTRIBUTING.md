# Contributing

Personal project, but PRs are welcome. Ground rules:

- **Run the tests before opening a PR.** Web tests require Node 18+; bridge tests require
  Python 3.11+ with `server/requirements-dev.txt`:

  ```bash
  node --test tests/*.test.js
  server/.venv/bin/python -m pytest tests/test_cast_discovery.py
  ```

- **No build step in `server/web/`.** Keep the UI plain HTML, CSS, and vanilla JavaScript.
  Shared logic modules (`routing.js`, `lyrics.js`) should stay UMD-style IIFEs so they work
  directly in the browser and under Node's test runner.
- **Keep version stamps in sync.** Whenever you bump `BRIDGE_VERSION` in `server/app.py`,
  bump `VERSION` in `server/web/app.js` in the same change — both are sent in Jellyfin
  `Authorization` headers, and a mismatch splits one remote into two Jellyfin devices.
- **No hardcoded secrets or LAN IPs.** All runtime configuration lives in `.env` (gitignored;
  document new variables in `.env.example` and [README.md](README.md#configuration)).
- **Preserve the credential boundaries.** The Aura pairing token stays on the bridge; never
  expose it to browser JavaScript or return it from an API route. See
  [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#security-model).
- **Assume plain HTTP on the LAN.** Do not rely on secure-context-only Web APIs (such as
  `crypto.randomUUID` without a fallback) or require a service worker for core behaviour.
- **Keep the UI phone-first and Atmos-respecting.** Match the Material 3 Expressive tokens in
  `server/web/expressive.css`, keep the top bar on one row on narrow phones, and do not add
  in-app volume controls (the AVR owns volume so Aura's bitstream stays untouched).
- **Protocol changes travel together.** Any change to the port-8099 mirror-link contract must
  update [docs/PROTOCOL.md](docs/PROTOCOL.md) alongside Aura's
  [REMOTE-CONTROL.md](https://github.com/gahtv/Aura/blob/main/docs/REMOTE-CONTROL.md) and
  remain compatible with older Aura releases where possible.

## Translations

To add a new language or improve existing translations, head to
[Crowdin](https://crowdin.com/project/aura-music-player) — manual translation PRs are no longer
needed. New English strings in `server/web/i18n/en.json` surface automatically in Crowdin, and
completed translations come back as a single maintained PR.

When adding or changing UI text in a code PR, wrap dynamic strings in `tr(...)` and update
`server/web/i18n/en.json` (`tests/i18n.test.js` checks that `en.json` stays in sync). Missing
translations fall back to English at runtime.
