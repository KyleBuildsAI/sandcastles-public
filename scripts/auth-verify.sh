#!/usr/bin/env bash
# Auth-hardening acceptance proof. Run inside the lxc (docker host) from
# /opt/sandcastles.
#
# Part A (live stack, read-only): unauthenticated requests to 10 sampled
#         routes must 401; health probes stay 200. No credentials are sent,
#         so nothing rate-limits and no live session is touched.
# Part B (live stack): an unauthenticated WebSocket to /ws must be refused
#         with close code 4001.
# Part C (throwaway container with a KNOWN password, isolated redis db and
#         the sandcastles_test database): correct login shows the hardened
#         cookie flags; CSRF blocks cross-origin cookie POSTs; API keys work
#         once and die on revoke; wrong-password spam hits the rate limit.
set -uo pipefail

BASE="${BASE:-https://localhost}"
CURL="curl -sk"
PASS=0; FAIL=0
ck() { # ck <name> <expected> <actual>
  if [ "$2" = "$3" ]; then PASS=$((PASS+1)); echo "PASS  $1 (got $3)";
  else FAIL=$((FAIL+1)); echo "FAIL  $1 (expected $2, got $3)"; fi
}

echo "──────────────── Part A: default-deny sweep (live stack, via Caddy) ────────────────"
ROUTES="/v1/tasks /v1/chat/history /v1/models /v1/skills /v1/memory/facts /v1/dead-letter /v1/api-keys /v1/agents /v1/schedules /v1/wallets"
for r in $ROUTES; do
  code=$($CURL -o /dev/null -w "%{http_code}" "$BASE$r")
  ck "GET $r unauthenticated" 401 "$code"
done
ck "POST /v1/tasks unauthenticated" 401 "$($CURL -o /dev/null -w "%{http_code}" -X POST -H 'Content-Type: application/json' -d '{"message":"x"}' "$BASE/v1/tasks")"
ck "GET /health stays public"  200 "$($CURL -o /dev/null -w "%{http_code}" "$BASE/health")"
ck "GET /healthz stays public" 200 "$($CURL -o /dev/null -w "%{http_code}" "$BASE/healthz")"

echo "──────────────── Part B: WebSocket refuses unauthenticated connect ─────────────────"
WS_RESULT=$(docker exec sandcastles-api node -e '
const WebSocket = require("ws");
const ws = new WebSocket("ws://localhost:3000/ws");
const timer = setTimeout(() => { console.log("TIMEOUT-no-close"); process.exit(1); }, 9000);
ws.on("close", (code) => { clearTimeout(timer); console.log("closed", code); process.exit(0); });
ws.on("error", (e) => { clearTimeout(timer); console.log("error", e.message); process.exit(0); });
' 2>&1 | tail -1)
echo "  ws result: $WS_RESULT"
case "$WS_RESULT" in
  *"closed 4001"*) PASS=$((PASS+1)); echo "PASS  /ws unauthenticated connect closed with 4001";;
  *) FAIL=$((FAIL+1)); echo "FAIL  /ws expected close 4001, got: $WS_RESULT";;
esac

echo "──────────────── Part C: throwaway instance with a known password ──────────────────"
TEST_PASSWORD="proof-password-123"
TEST_HASH=$(docker exec sandcastles-api node -e "console.log(require('bcryptjs').hashSync('$TEST_PASSWORD', 10))")
PG_USER=$(docker exec sandcastles-postgres printenv POSTGRES_USER)
PG_PASS=$(docker exec sandcastles-postgres printenv POSTGRES_PASSWORD)
REDIS_PASS=$(grep -E '^REDIS_PASSWORD=' /opt/sandcastles/.env | cut -d= -f2-)

NET=$(docker network ls --format '{{.Name}}' | grep -E 'sandcastles-net$' | head -1)
docker rm -f sandcastles-auth-proof >/dev/null 2>&1
docker run -d --name sandcastles-auth-proof --network "$NET" \
  -e DATABASE_URL="postgresql://$PG_USER:$PG_PASS@sandcastles-postgres:5432/sandcastles_test" \
  -e REDIS_URL="redis://:$REDIS_PASS@sandcastles-redis:6379/5" \
  -e JWT_SECRET="proof-secret-proof-secret-proof-secret-42" \
  -e LITELLM_API_KEY="proof-litellm-key" \
  -e LITELLM_URL="http://sandcastles-litellm:4000" \
  -e ADMIN_PASSWORD_HASH="$TEST_HASH" \
  -e NODE_ENV=production -e PORT=3000 -e SERVICE_NAME=auth-proof \
  sandcastles-api:local >/dev/null

T="http://localhost:3000"
X() { docker exec sandcastles-auth-proof sh -c "$1"; }
UP=""
for i in $(seq 1 40); do
  UP=$(X "curl -s -o /dev/null -w '%{http_code}' $T/health" 2>/dev/null)
  [ "$UP" = "200" ] && break; sleep 2
done
echo "  throwaway /health: $UP"

echo "-- C1: correct login sets hardened cookie flags --"
HDRS=$(X "curl -s -D - -o /dev/null -X POST -H 'Content-Type: application/json' -d '{\"password\":\"$TEST_PASSWORD\"}' $T/v1/auth/login")
echo "$HDRS" | grep -i "^set-cookie: sandcastles_token" | cut -c1-120
COOKIE_LINE=$(echo "$HDRS" | grep -i "^set-cookie: sandcastles_token")
if echo "$COOKIE_LINE" | grep -qi httponly && echo "$COOKIE_LINE" | grep -qi secure && echo "$COOKIE_LINE" | grep -qi "samesite=strict"; then
  PASS=$((PASS+1)); echo "PASS  cookie flags HttpOnly + Secure + SameSite=Strict"
else
  FAIL=$((FAIL+1)); echo "FAIL  cookie flags missing on Set-Cookie"
fi
TOKEN=$(X "curl -s -X POST -H 'Content-Type: application/json' -d '{\"password\":\"$TEST_PASSWORD\"}' $T/v1/auth/login" | grep -oE '"token":"[^"]+"' | cut -d'"' -f4)
ck "login returns a session token" yes "$([ -n "$TOKEN" ] && echo yes || echo no)"

echo "-- C2: CSRF - cookie-authed cross-site POST is blocked --"
CODE=$(X "curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -H 'Origin: https://evil.example' -H 'Cookie: sandcastles_token=$TOKEN' -d '{\"name\":\"x\"}' $T/v1/api-keys")
ck "cross-origin cookie POST blocked" 403 "$CODE"
CODE=$(X "curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -H 'Origin: http://localhost:3000' -H 'Cookie: sandcastles_token=$TOKEN' -d '{\"name\":\"same-origin-proof\"}' $T/v1/api-keys")
ck "same-origin cookie POST allowed" 201 "$CODE"

echo "-- C3: API keys - shown once, work via X-API-Key, die on revoke --"
CREATE=$(X "curl -s -X POST -H 'Content-Type: application/json' -H 'Authorization: Bearer $TOKEN' -d '{\"name\":\"proof\"}' $T/v1/api-keys")
KEY=$(echo "$CREATE" | grep -oE '"key":"sck_[0-9a-f]+"' | cut -d'"' -f4)
KID=$(echo "$CREATE" | grep -oE '"id":"[0-9a-f-]+"' | head -1 | cut -d'"' -f4)
echo "  created key: $(echo "$KEY" | cut -c1-12)... id: ${KID:0:8}"
ck "X-API-Key grants access" 200 "$(X "curl -s -o /dev/null -w '%{http_code}' -H 'X-API-Key: $KEY' $T/v1/models")"
ck "list never returns plaintext" 0 "$(X "curl -s -H 'Authorization: Bearer $TOKEN' $T/v1/api-keys" | grep -c "$KEY")"
X "curl -s -o /dev/null -X DELETE -H 'Authorization: Bearer $TOKEN' $T/v1/api-keys/$KID"
sleep 1
ck "revoked key is refused" 401 "$(X "curl -s -o /dev/null -w '%{http_code}' -H 'X-API-Key: $KEY' $T/v1/models")"

echo "-- C4: repeated wrong passwords hit the rate limit (run LAST: locks the IP) --"
LAST=""
for i in 1 2 3 4 5 6; do
  LAST=$(X "curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{\"password\":\"wrong-$i\"}' $T/v1/auth/login")
  echo "  attempt $i -> $LAST"
done
ck "6th wrong password rate-limited" 429 "$LAST"

docker rm -f sandcastles-auth-proof >/dev/null 2>&1
echo "─────────────────────────────────────────────────────────────────────────────────────"
echo "RESULT: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
