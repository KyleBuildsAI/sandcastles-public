#!/usr/bin/env bash
# check-no-invalidate-count.sh
#
# Asserts the count of "MUST NOT call invalidateSessionPrompt" comment
# blocks across the codebase is >= the documented floor. The frozen-
# snapshot pattern from Prompt 1 of the Hermes integration series depends
# on every autonomous writer carrying this comment.
#
# If you legitimately remove a writer, update FLOOR in this script in the
# same commit and explain why in the commit message. Do not bypass.
#
# Failure-mode tested at install time (Prompt 10): temporarily renaming
# one guard's comment string drops the count to 9 and the script exits 1
# with the documented diagnostic. Restoring the comment returns exit 0.

set -euo pipefail

FLOOR=11

# Resolve the repo root regardless of where the script is invoked from.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_ROOT"

count=$(grep -rn "MUST NOT call invalidateSessionPrompt" \
  --include="*.ts" --include="*.js" --include="*.py" \
  . 2>/dev/null \
  | grep -v node_modules \
  | grep -v "/dist/" \
  | wc -l \
  | tr -d ' ')

if [ "$count" -lt "$FLOOR" ]; then
  echo "FAIL: no-invalidate guard count is $count, floor is $FLOOR" >&2
  echo "" >&2
  echo "The frozen-snapshot contract from Prompt 1 has been silently breached." >&2
  echo "Either:" >&2
  echo "  1. A required guard was removed without updating the floor — restore it" >&2
  echo "  2. A writer was legitimately removed — update FLOOR in this script and" >&2
  echo "     explain why in the commit message" >&2
  echo "" >&2
  echo "Current guard locations:" >&2
  grep -rn "MUST NOT call invalidateSessionPrompt" \
    --include="*.ts" --include="*.js" --include="*.py" \
    . 2>/dev/null | grep -v node_modules | grep -v "/dist/" >&2
  exit 1
fi

if [ "$count" -gt "$FLOOR" ]; then
  echo "INFO: no-invalidate guard count is $count, floor is $FLOOR."
  echo "      You can raise FLOOR to $count in scripts/check-no-invalidate-count.sh"
  echo "      to lock in the new minimum (recommended after each new writer)."
fi

echo "OK: $count guards present (floor: $FLOOR)"
exit 0
