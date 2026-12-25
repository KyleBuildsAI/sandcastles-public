# SandCastles Security Review

This document covers the security posture of the SandCastles system, including known risks, mitigations, and items deferred to future phases.

## Threat Model

SandCastles is a **single-user, private-network** system meant to be reachable only over your LAN or a private VPN such as Tailscale. There is no public internet exposure. The threat model assumes:

- The network is trusted (home LAN behind a router with NAT)
- The single user is the only authorized operator
- External attack surface is limited to Telegram bot (internet-facing) and HTTPS (LAN-only)

## 1. Docker Socket Mount

**Risk:** The API container mounts `/var/run/docker.sock`, giving it full Docker daemon access. A compromised API server could create privileged containers, access host filesystems, or escape the container.

**Why it's needed:** Code sandbox execution (`code_execute` tool) creates ephemeral Docker containers for running user-submitted code. PostgreSQL backup (`pg_dump`) executes inside the database container via Docker exec.

**Mitigations:**
- Sandbox containers run with `NetworkMode: "none"` (no network access by default)
- Memory limited to `SANDBOX_MEMORY_MB` (default 512MB)
- Execution timeout of `SANDBOX_TIMEOUT_S` (default 30s)
- Containers are removed after execution (no persistent state)
- No host filesystem mounts in sandbox containers
- The workspace volume is the only shared storage

**Recommendation:** Acceptable for single-user private system. If multi-user access is ever added, switch to gVisor/Kata containers or a rootless Docker setup.

## 2. JWT in localStorage

**Risk:** The web dashboard stores the JWT token in `localStorage`. If an XSS vulnerability exists, an attacker could steal the token.

**Why it's acceptable:**
- Single-user system - no untrusted content is rendered in the dashboard
- Dashboard is served over HTTPS (self-signed cert via Caddy)
- Only accessible on LAN or Tailscale
- Token expires in 24 hours (`JWT_EXPIRY`)

**Recommendation:** Acceptable. If the dashboard is ever exposed to the public internet, switch to `httpOnly` cookies with `SameSite=Strict`.

## 3. POST /v1/config/pin is Public

**Risk:** The PIN configuration endpoint is whitelisted from auth middleware, meaning anyone on the network could set or change the PIN.

**Why it's public:** Chicken-and-egg problem - you need a PIN to log in, but you need to be logged in to set a PIN. The endpoint must be accessible during initial setup.

**Mitigations:**
- Only accessible on the private LAN (not internet-facing)
- Setting a PIN logs an audit event (`component: "auth"`)
- The existing PIN is overwritten (not appended), so the damage is limited to a denial-of-service scenario

**Recommendation:** Acceptable on a private network. If external access is added, require the current PIN in the change request body.

## 4. Credential Rotation

### Telegram Bot Token
- **Where:** `.env` → `TELEGRAM_BOT_TOKEN`
- **Rotation:** Open Telegram, message `@BotFather`, send `/revoke`, select the bot, then `/newbot` or `/token` to get a new token
- **After rotation:** Update `.env`, restart API (`docker compose restart sandcastles-api`)

### Gmail App Password
- **Where:** `.env` → `GMAIL_APP_PASSWORD`
- **Rotation:** Go to https://myaccount.google.com/apppasswords, revoke the old password, generate a new one
- **After rotation:** Update `.env`, restart API

### JWT Secret
- **Where:** `.env` → `JWT_SECRET`
- **Rotation:** `openssl rand -base64 48` → update `.env`, restart API
- **Effect:** All existing tokens are immediately invalidated; users must re-authenticate

### PIN
- **Where:** Stored as a bcrypt hash in the `approval_config` table
- **Rotation:** `curl -X POST /v1/config/pin -d '{"pin":"1234"}'` or `sandcastles pin set`
- **Effect:** Immediate; next login requires the new PIN

### PostgreSQL Password
- **Where:** `.env` → `POSTGRES_PASSWORD`
- **Rotation:** Update `.env`, then `docker compose down && docker compose up -d` (full restart needed)

### Redis Password
- **Where:** `.env` → `REDIS_PASSWORD`
- **Rotation:** Update `.env`, full restart

### LiteLLM Master Key
- **Where:** `.env` → `LITELLM_MASTER_KEY`
- **Rotation:** Update `.env`, full restart

## 5. Telegram Bot Access Control

**Implementation:** The `TELEGRAM_ALLOWED_USER` environment variable restricts the bot to a single Telegram username (case-insensitive comparison).

**Behavior:** Messages from unauthorized users are silently ignored (no error response to avoid revealing the bot exists to strangers). Rejected attempts are logged with `component: "telegram"` and `level: "warn"`.

**Configuration:** Set `TELEGRAM_ALLOWED_USER=your_telegram_username` in `.env`.

## 6. Login Rate Limiting

**Implementation:** In-memory rate limiter in `lib/auth.ts`.

| Parameter | Value |
|---|---|
| Max attempts | 5 per IP |
| Window | 60 seconds |
| Lockout duration | 5 minutes |

**Behavior:** After 5 failed PIN attempts from the same IP within 60 seconds, all subsequent login attempts (including correct PINs) are rejected with HTTP 429 and a `retry_after` field in seconds.

**Limitation:** In-memory state is lost on API restart. This is acceptable - a restart is itself a disruption, and the attacker would need to restart the brute-force from zero.

## 7. Auth Audit Logging

All authentication events are logged to the `log_entries` table with `component: "auth"`:

| Event | Level |
|---|---|
| Login successful | info |
| Login failed (invalid PIN) | warn |
| Rate limit triggered | warn |
| PIN changed | info |

Query with: `GET /v1/logs?component=auth` or `sandcastles logs --component auth`.

## 8. What's NOT Implemented (and Why)

| Item | Reason |
|---|---|
| HashiCorp Vault | Overkill for single-user. `.env` file on encrypted ZFS is sufficient. |
| Encrypted database columns | ZFS dataset encryption covers data-at-rest. Application-level encryption adds complexity without meaningful security gain for a single-user system. |
| CSRF protection | No cookies are used for auth (JWT in Authorization header). CSRF is not applicable. |
| Content Security Policy | Dashboard is not internet-facing. CSP would add complexity without mitigating real threats. |
| Advanced rate limiting (Redis-backed) | In-memory is sufficient for single-user. No horizontal scaling means no need for shared state. |
| IP allowlisting | LAN-only access is already enforced by network topology. |
| 2FA/TOTP | PIN + private network is sufficient. TOTP would add friction for a single user. |
