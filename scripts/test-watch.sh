#!/usr/bin/env bash
# Watch mode for the unit suite: tsc --watch recompiles src -> dist in the
# background while node --test --watch reruns the foundation suites on
# every dist change. New test FILES need a restart (the glob is expanded
# once at startup).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
API_DIR="$(dirname "$SCRIPT_DIR")/services/api"
cd "$API_DIR"

node_modules/.bin/tsc
node_modules/.bin/tsc --watch --preserveWatchOutput >/dev/null &
TSC_PID=$!
trap 'kill "$TSC_PID" 2>/dev/null || true' EXIT

node --experimental-test-module-mocks --test --watch --no-warnings dist/__tests__/foundation-*.test.js
