#!/bin/bash
# Pre-merge guardrail for Aura Remote: one command that must pass before a PR lands.
#
#   ./scripts/check.sh
#
# Runs:
#   1. BRIDGE_VERSION (server/app.py) == VERSION (server/web/app.js) sync check
#   2. Node unit tests (tests/*.test.js)
#   3. Python pytest suite (tests/)
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [ -x "$ROOT_DIR/server/.venv/bin/python" ]; then
  PYTHON="$ROOT_DIR/server/.venv/bin/python"
elif [ -x "$ROOT_DIR/.venv/bin/python" ]; then
  PYTHON="$ROOT_DIR/.venv/bin/python"
else
  PYTHON="python3"
fi

echo "==> version sync check"
"$PYTHON" - <<'PY'
import pathlib, re, sys

app_py = pathlib.Path("server/app.py").read_text(encoding="utf-8")
app_js = pathlib.Path("server/web/app.js").read_text(encoding="utf-8")

m_py = re.search(r'^BRIDGE_VERSION\s*=\s*["\']([^"\']+)["\']', app_py, re.M)
m_js = re.search(r'^const\s+VERSION\s*=\s*["\']([^"\']+)["\']', app_js, re.M)

if not m_py or not m_js:
    print("Could not locate BRIDGE_VERSION or VERSION", file=sys.stderr)
    sys.exit(1)

if m_py.group(1) != m_js.group(1):
    print(
        f"Version mismatch: server/app.py BRIDGE_VERSION={m_py.group(1)!r} "
        f"!= server/web/app.js VERSION={m_js.group(1)!r}",
        file=sys.stderr,
    )
    sys.exit(1)

print(f"OK: BRIDGE_VERSION == VERSION == {m_py.group(1)}")
PY

echo "==> node --test tests/*.test.js"
node --test tests/*.test.js

echo "==> pytest tests/"
"$PYTHON" -m pytest tests/

echo "==> all checks passed"
