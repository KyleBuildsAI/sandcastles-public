#!/usr/bin/env bash
# Whole-codebase line-coverage report + gate for every SandCastles system.
#
# Honest measurement: counts EVERY source file (c8 --all / vitest coverage.all),
# not just files a test imported, so coverage cannot be gamed by leaving whole
# files untouched. (Node's native --experimental-test-coverage silently omits
# never-imported files, which is why we wrap the API/CLI suites with c8.)
#
#   bash scripts/coverage.sh          # report line % for each system
#   bash scripts/coverage.sh --check  # report + exit 1 if any system is below
#                                     # its per-system floor (the ratchet below)
#
# Per-system floors (the ratchet): set just under each system's real coverage so
# the gate is green today and blocks regressions, then bump them (never lower)
# as the suites grow. Current actuals: API ~77%, CLI ~95%, Dashboard ~0% (the
# SPA suite is nascent). The floors carry a small buffer for CI run-to-run
# variance.
#
# A system that cannot be measured -- a build or test failure yielding a
# non-numeric result such as BUILD_FAILED -- is counted as 0% coverage, so it
# fails any positive floor. A broken build can therefore never be silently
# passed (it was, before this fix: `[ BUILD_FAILED -lt 80 ]` errored and fell
# through to the pass branch). A floor-0 system is not flaked by transient empty
# output, since 0% already clears a 0 floor.
#
# The gate enforces the COVERAGE FLOOR only. It deliberately tolerates the known
# pre-existing cross-file test-isolation failures in the API suite (a handful of
# tests that pass in isolation but flake in the full run due to a process.env /
# global leak between files under `node --test`); those do not affect collected
# coverage. Fixing that isolation bug is tracked separately.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# Per-system line-coverage floors. Bump these up (never down) as coverage grows.
API_FLOOR=72
CLI_FLOOR=90
DASH_FLOOR=0

CHECK=0
[ "${1:-}" = "--check" ] && CHECK=1
rc=0

# DB-backed integration tests that require a live Postgres (unavailable in CI);
# excluded from the unit-coverage gate run.
API_SKIP='core-memory-bound|memory-scanner'

extract_lines() { grep -oE 'Lines[^0-9]*[0-9]+(\.[0-9]+)?' | grep -oE '[0-9]+(\.[0-9]+)?' | head -1; }

gate() { # $1=label  $2=lines%  $3=floor
  local label="$1" raw="${2:-}" floor="${3:-0}" intpct shown
  if printf '%s' "$raw" | grep -qE '^[0-9]+(\.[0-9]+)?$'; then
    intpct="${raw%.*}"; shown="${raw}% lines"
  else
    # Unmeasurable (BUILD_FAILED / empty output): count as 0% so a broken build
    # fails any positive floor and is never silently passed.
    intpct=0; shown="unmeasured (${raw:-no output}), counted as 0% lines"
  fi
  if [ "$CHECK" = "1" ]; then
    if [ "${intpct:-0}" -lt "$floor" ]; then
      printf '  ✗ %-10s %s  (< %s%% floor)\n' "$label" "$shown" "$floor"; rc=1
    else
      printf '  ✓ %-10s %s  (>= %s%% floor)\n' "$label" "$shown" "$floor"
    fi
  else
    printf '  • %-10s %s\n' "$label" "$shown"
  fi
}

c8_lines() { # $1=service-dir  $2=skip-regex
  ( cd "$ROOT/$1" || return 1
    npm run build >/dev/null 2>&1 || { echo "BUILD_FAILED"; return 1; }
    local tests
    tests=$(ls dist/__tests__/*.test.js 2>/dev/null | { [ -n "$2" ] && grep -vE "$2" || cat; } | tr '\n' ' ')
    [ -z "$tests" ] && { echo "0"; return 0; }
    npx c8 --all --include='dist/**/*.js' --exclude='dist/__tests__/**' --reporter=text-summary \
      node --experimental-test-module-mocks --test --test-timeout=20000 --no-warnings $tests 2>/dev/null \
      | extract_lines )
}

echo "===== SandCastles coverage ====="
gate "API"       "$(c8_lines services/api "$API_SKIP")" "$API_FLOOR"
gate "CLI"       "$(c8_lines cli '')" "$CLI_FLOOR"
gate "Dashboard" "$( cd "$ROOT/services/dashboard" && \
  node_modules/.bin/vitest run --coverage --coverage.all --coverage.provider=v8 \
    --coverage.include='src/**' --coverage.reporter=text-summary 2>/dev/null | extract_lines )" "$DASH_FLOOR"

[ "$CHECK" = "1" ] && { echo; [ "$rc" -eq 0 ] && echo "Gate PASSED (every system at or above its floor)" || echo "Gate FAILED"; }
exit $rc
