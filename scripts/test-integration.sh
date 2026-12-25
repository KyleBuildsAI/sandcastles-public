#!/usr/bin/env bash
# Integration-test wrapper: (re)creates the dedicated test database as a
# schema-only clone of the live DB, then runs the integration suite against
# it. The live database, Redis, LiteLLM, and the API container are never
# touched: the suite mocks the LLM and queue modules and connects only to
# TEST_DATABASE_URL.
#
# Usage:
#   npm run test:integration          (from services/api, needs docker)
#   TEST_DATABASE_URL=postgresql://.../sandcastles_test npm run test:integration
#
# Env overrides: TEST_DB_NAME (sandcastles_test), PG_CONTAINER
# (sandcastles-postgres).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(dirname "$SCRIPT_DIR")"
API_DIR="$REPO_ROOT/services/api"
TEST_DB_NAME="${TEST_DB_NAME:-sandcastles_test}"
PG_CONTAINER="${PG_CONTAINER:-sandcastles-postgres}"

if [[ "$TEST_DB_NAME" != *_test ]]; then
  echo "refusing: TEST_DB_NAME ('$TEST_DB_NAME') must end in _test" >&2
  exit 1
fi

if [[ -z "${TEST_DATABASE_URL:-}" ]]; then
  if ! command -v docker >/dev/null 2>&1; then
    echo "docker not found and TEST_DATABASE_URL not set." >&2
    echo "Either run where the compose stack lives, or export TEST_DATABASE_URL." >&2
    exit 1
  fi

  PG_USER="$(docker exec "$PG_CONTAINER" printenv POSTGRES_USER)"
  PG_PASS="$(docker exec "$PG_CONTAINER" printenv POSTGRES_PASSWORD)"
  PG_DB="$(docker exec "$PG_CONTAINER" printenv POSTGRES_DB)"
  PG_IP="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$PG_CONTAINER")"

  echo "[test-db] recreating $TEST_DB_NAME from $PG_DB (schema only, no data)"
  docker exec "$PG_CONTAINER" psql -U "$PG_USER" -d postgres -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE IF EXISTS $TEST_DB_NAME WITH (FORCE)" \
    -c "CREATE DATABASE $TEST_DB_NAME" >/dev/null
  docker exec "$PG_CONTAINER" sh -c \
    "pg_dump -U '$PG_USER' --schema-only '$PG_DB' | psql -q -U '$PG_USER' -d '$TEST_DB_NAME'" >/dev/null

  PG_PASS_ENC="$(node -e 'console.log(encodeURIComponent(process.argv[1]))' "$PG_PASS")"
  export TEST_DATABASE_URL="postgresql://$PG_USER:$PG_PASS_ENC@$PG_IP:5432/$TEST_DB_NAME"
  echo "[test-db] TEST_DATABASE_URL -> postgres at $PG_IP/$TEST_DB_NAME"
fi

cd "$API_DIR"
node_modules/.bin/tsc
exec node --experimental-test-module-mocks --test --no-warnings dist/__tests__/integration-*.test.js
