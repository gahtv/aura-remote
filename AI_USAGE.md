# AI Usage Disclosure

Aura Remote is a personal project built **with substantial AI assistance**. This file describes
how it was built so anyone evaluating or running the codebase knows what they are looking at.

## How the project was built

- Aura Remote was developed iteratively in collaboration with AI coding agents working under
  the project author's direction.
- AI agents wrote the vast majority of the code in this repository: the FastAPI bridge, Cast
  discovery and playback wiring, session authentication, the vanilla HTML/CSS/JS PWA, routing
  and lyric parsers, and the test suites.
- The human's role was directing the project: defining the UX and Connect-style architecture,
  testing on real phones, browsers, Jellyfin servers, and TV hardware, reviewing PRs, and
  prioritising fixes.
- The README, architecture notes, protocol docs, and this file were also AI-drafted and
  human-approved.

## What this means for you

- The code is **not line-by-line hand-reviewed** by a human before it ships. Treat it
  accordingly: it works on the author's LAN and hardware, but it has had **no formal security
  review**. Automated Node and pytest suites cover core routing, lyric parsing, sign-in/out,
  artwork fallbacks, mirroring, and Cast discovery (see [README.md](README.md#development)).
- Use it on a trusted LAN with your own Jellyfin server and Aura TV at your own risk. The app
  contains no telemetry and makes no third-party network calls — it talks only to your
  configured Jellyfin server, your Aura TV, and LAN Cast targets.
- Contributions, issues, and bug reports are welcome — with the understanding that fixes will
  likely also be AI-assisted.

## Scope of AI use in this repository

| Area | AI involvement |
|---|---|
| Bridge (`server/app.py`, Docker setup) | Written by AI agents, human-directed and human-tested |
| Web UI (`server/web/`) | Written by AI agents, human-directed and human-tested |
| Documentation (`README.md`, `docs/`, this file) | AI-drafted, human-approved |
| Testing | Automated Node + pytest suites plus human phone/TV checks |
| Security review | None — AI-assisted development, not audited |
