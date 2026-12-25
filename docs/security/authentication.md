# Authentication

Everything is locked behind login. Authentication is ALWAYS enforced; there is
no auth-off mode anymore. Network protection (Tailscale, VPN, LAN isolation)
is additive, never a substitute, so the stack is safe to deploy beyond a
trusted network.

## Entry-point map

| Entry point | Exposure | Auth |
|---|---|---|
| Caddy 80/443 | public ingress | serves the dashboard; proxies `/v1` + `/ws` to the API |
| Dashboard routes | via Caddy | session required (ProtectedRoute); `/login` is the only open page |
| REST API `/v1/*` | via Caddy + loopback :3100 | default-DENY middleware; see allowlist below |
| WebSocket `/ws` | via Caddy | authenticated ON CONNECT (session cookie on the upgrade), first-message token fallback, 5s deadline, close on failure |
| WS gateways (terminal, voice x3, browser-live) | via Caddy | each verifies the JWT at upgrade/first frame; enforcement is unconditional |
| Webhook receivers `/v1/webhooks/:path` | public path | per-hook MANDATORY shared secret; secretless hooks are refused (403) |
| LiteLLM :4000 (admin UI + gateway) | loopback-only bind | plus LiteLLM master-key auth |
| GlitchTip :8010 | published | GlitchTip's own Django login; registration disabled by default |
| SearXNG, Postgres, Redis | internal docker network only | no host exposure |
| API :3100 | loopback-only bind | for operator curls/smoke tests on the docker host |

## Public allowlist (everything else 401s)

`/health`, `/healthz`, `/v1/auth/login|logout|status|sso-status|setup-password|rotate-pin`,
`/v1/auth/google/*`, `/v1/config/pin` (first-run bootstrap), `/v1/cert` (HTTPS
trust bootstrap), `/v1/webhooks/*` (secret-gated inside), `/v1/widgets/c/*` and
GET `/v1/files/<uuid>/serve` (null-origin sandboxed iframes cannot send
credentials). The allowlist lives in one place: `isPublicPath()` in
`services/api/src/lib/auth.ts`.

## Session auth (dashboard)

- Single admin user. Credential: a bcrypt password (cost 12), set either at
  deploy time via `ADMIN_PASSWORD_HASH` in `.env` (wins over DB) or at first
  run via `POST /v1/auth/setup-password` / Settings -> Security. Until a
  password is set, the legacy 4-6 digit PIN still logs in (compat); once set,
  the PIN only confirms tier-3 approvals.
- Sessions are JWTs (HS256, algorithm pinned) delivered as an
  `httpOnly; Secure; SameSite=Strict` cookie (`sandcastles_token`) plus a JSON
  copy for CLI/WS clients. No expiry by design; revocation is the session
  epoch ("log out all devices", auto-bumped on PIN/2FA/password changes).
- CSRF: SameSite=Strict plus an Origin/Host check on every cookie-authed
  non-GET request (`csrfMiddleware`). Bearer/API-key requests are exempt
  (cross-site attackers cannot attach those).
- Login rate limiting: 5 failures/minute per IP -> 5 minute lockout (429), on
  top of an express-rate-limit bucket on the auth endpoints.
- Logout: `POST /v1/auth/logout` clears the cookie.
- 2FA (TOTP + recovery codes) and Google SSO (allowlisted emails) already sit
  on this flow. The login surface is provider-shaped: local-password and
  google-oauth today; more OAuth providers plug in beside them without
  touching session issuance.

## Programmatic access (agents, scripts)

API keys: `POST /v1/api-keys {name}` (session required) returns `sck_...`
ONCE; only its sha256 lands in Postgres. Use it as an `X-API-Key` header.
`GET /v1/api-keys` lists prefixes + last-used; `DELETE /v1/api-keys/:id`
revokes (takes effect within 30s due to the verify cache). Bearer JWTs also
remain valid for existing tooling.

## Sidecar decisions (and why)

- **LiteLLM**: bound to `127.0.0.1:4000`. The API reaches it over the internal
  docker network; nothing external needs it. Its API demands the master key
  regardless; the loopback bind keeps the admin UI off the network entirely.
- **GlitchTip**: keeps its published port because it ships its OWN full auth
  stack (Django sessions); `ENABLE_USER_REGISTRATION=False` so no stranger can
  self-provision an account. Bind it to loopback too if you never browse it
  from another machine.
- **API :3100**: loopback-only; all real traffic flows through Caddy.
- **SearXNG/Postgres/Redis**: never published; internal network only.
- There is no Bull Board or similar queue UI in this stack; the dead-letter
  dashboard page is served through the authenticated app.

## Both modes

- **Auth always on** (this document): safe on any network.
- **Tailscale optional**: keep the tailnet in front for transport/network
  privacy; login is still required. Nothing in the stack assumes the network
  is trusted.
