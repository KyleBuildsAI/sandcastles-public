#!/usr/bin/env bash
# End-to-end smoke test: assumes docker compose is UP, submits one trivial
# orchestrated task through the real API and asserts it completes. See
# src/__tests__/smoke-task.e2e.ts for behavior and env knobs (API_URL,
# SANDCASTLES_TOKEN, SMOKE_TIMEOUT_MS).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
API_DIR="$(dirname "$SCRIPT_DIR")/services/api"
cd "$API_DIR"

export API_URL="${API_URL:-http://localhost:3100}"
echo "[smoke] target API: $API_URL"

# Auth is always on: mint a session token from the running api container when
# the operator did not provide one (works on the docker host only).
if [ -z "${SANDCASTLES_TOKEN:-}" ] && command -v docker >/dev/null 2>&1; then
  SANDCASTLES_TOKEN=$(docker exec sandcastles-api node -e "import('./dist/lib/auth.js').then(m=>console.log(m.signToken()))" 2>/dev/null || true)
  export SANDCASTLES_TOKEN
  [ -n "$SANDCASTLES_TOKEN" ] && echo "[smoke] minted a session token via sandcastles-api"
fi

node_modules/.bin/tsc
exec node --test --no-warnings dist/__tests__/smoke-task.e2e.js
