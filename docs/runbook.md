# SandCastles Operations Runbook

All commands run from the repository root on the Docker host.

## 1. Start / Stop / Restart

### Start all services

```bash
docker compose up -d
```

### Stop all services

```bash
docker compose down
```

### Restart a single service

```bash
docker compose restart sandcastles-api
```

### Restart everything (preserves data)

```bash
docker compose down && docker compose up -d
```

### Check container status

```bash
docker compose ps
```

## 2. Health Checks

### API health (from host)

```bash
curl -sk https://localhost/health
# Expected: {"status":"ok","timestamp":"..."}
```

### Direct API (bypassing Caddy)

```bash
curl -s http://localhost:3100/health
```

### Full system status

```bash
TOKEN=$(curl -sk -X POST https://localhost/v1/auth/login -H "Content-Type: application/json" -d '{"pin":"YOUR_PIN"}' | python3 -c "import sys,json; print(json.load(sys.stdin)['token'])")
curl -sk https://localhost/v1/status -H "Authorization: Bearer $TOKEN"
```

### Dashboard

Open `https://localhost` in a browser (accept self-signed cert).

### CLI

```bash
sandcastles status
```

## 3. View Logs

### Docker container logs

```bash
# API server (last 50 lines)
docker compose logs sandcastles-api --tail 50

# Follow live
docker compose logs -f sandcastles-api

# All containers
docker compose logs --tail 20
```

### Structured logs (from database)

```bash
# Via CLI
sandcastles logs                     # Last 50
sandcastles logs --level error       # Errors only
sandcastles logs --component auth    # Auth events
sandcastles logs --component backup  # Backup events

# Via API
curl -sk "https://localhost/v1/logs?level=error&limit=20" -H "Authorization: Bearer $TOKEN"
```

### Dashboard

Navigate to `https://localhost/observability` for log search with filters.

## 4. Rotate Credentials

### Telegram Bot Token

1. Open Telegram, message `@BotFather`
2. Send `/revoke`, select your bot
3. Send `/token` to get a new token
4. Update `.env`:
   ```bash
   # Edit on host:
   nano .env
   # Change TELEGRAM_BOT_TOKEN=new_token_here
   ```
5. Restart: `docker compose restart sandcastles-api`

### Gmail App Password

1. Go to https://myaccount.google.com/apppasswords
2. Revoke the old password, generate a new one
3. Update `GMAIL_APP_PASSWORD` in `.env`
4. Restart API

### JWT Secret

1. Generate: `openssl rand -base64 48`
2. Update `JWT_SECRET` in `.env`
3. Restart API
4. **All existing tokens are invalidated** - re-login required

### PIN

```bash
# Via API (no auth required)
curl -sk -X POST https://localhost/v1/config/pin -H "Content-Type: application/json" -d '{"pin":"1234"}'

# Via CLI
sandcastles pin set
```

### PostgreSQL / Redis / LiteLLM Master Key

1. Update the password in `.env`
2. Full restart required: `docker compose down && docker compose up -d`

## 5. Backup & Restore

### Trigger manual backup

```bash
TOKEN=$(curl -sk -X POST https://localhost/v1/auth/login -H "Content-Type: application/json" -d '{"pin":"YOUR_PIN"}' | python3 -c "import sys,json; print(json.load(sys.stdin)['token'])")
curl -sk -X POST https://localhost/v1/admin/backup -H "Authorization: Bearer $TOKEN"
# Returns: {"filename":"sandcastles-2026-04-09.sql","size":574822}
```

### List backups

```bash
curl -sk https://localhost/v1/admin/backups -H "Authorization: Bearer $TOKEN"
```

### Automatic backup schedule

Daily at 4 AM Pacific. Backups older than 30 days are automatically pruned.

### Where backups are stored

Inside the API container at `/workspace/backups/`. The workspace is a Docker volume (`sandcastles-workspace`).

To copy a backup to the host:

```bash
docker compose cp sandcastles-api:/workspace/backups/sandcastles-2026-04-09.sql /tmp/
```

### Restore from backup

```bash
# Copy backup into container first (if needed), then:
docker compose exec -T sandcastles-postgres psql -U sandcastles -d sandcastles -f /dev/stdin < /path/to/sandcastles-YYYY-MM-DD.sql
```

**Warning:** This drops and recreates all tables. Stop the API first to avoid conflicts:

```bash
docker compose stop sandcastles-api
# Run restore command above
docker compose start sandcastles-api
```

## 6. Common Issues

### LiteLLM using 800+ MB RAM

**Normal behavior.** The Python runtime + SDK imports consume ~800 MB at startup. This is a fixed cost, not a leak. See `docs/performance.md`.

### Telegram bot not responding

1. Check if the bot is running: `docker compose logs sandcastles-api | grep -i telegram`
2. Verify `TELEGRAM_BOT_TOKEN` is set in `.env`
3. Verify `TELEGRAM_ALLOWED_USER` matches your Telegram username (case-insensitive)
4. Check for rejected messages: `sandcastles logs --component telegram`

### Email/Calendar tools failing

These require external credentials:
- **Gmail:** `GMAIL_ADDRESS` + `GMAIL_APP_PASSWORD` in `.env`
- **Calendar:** Google service account JSON at `config/google/service-account.json` + `GOOGLE_CALENDAR_ID`

If not configured, the tools will report errors but the system continues working.

### Tasks stuck in "executing"

On API restart, `recoverStuckTasks()` automatically fails tasks older than `ORCHESTRATOR_TIMEOUT_MS` (10 minutes). To manually fail a stuck task:

```bash
docker compose exec -T sandcastles-postgres psql -U sandcastles -d sandcastles -c "UPDATE tasks SET status = 'failed', error_details = '{\\"error\\": \\"Manually failed\\"}', completed_at = NOW() WHERE id = 'TASK_ID_HERE';"
```

### Rate limit lockout (can't login)

If 5 wrong PINs were sent, wait 5 minutes or restart the API to clear in-memory lockout:

```bash
docker compose restart sandcastles-api
```

### Code sandbox failures

- Sandbox uses `node:22-alpine` with `sh` (not `bash`)
- Network is disabled by default (`SANDBOX_NETWORK=none`)
- Memory limit: `SANDBOX_MEMORY_MB` (default 512)
- Timeout: `SANDBOX_TIMEOUT_S` (default 30)

## 7. Update Container Images

### LiteLLM

```bash
# Edit docker-compose.yml - change image tag
# Then:
docker compose pull sandcastles-litellm && docker compose up -d sandcastles-litellm
```

### Caddy

```bash
docker compose pull sandcastles-caddy && docker compose up -d sandcastles-caddy
```

### PostgreSQL

**Caution:** Major version upgrades require `pg_dump` → restore. Minor version updates are safe:

```bash
docker compose pull sandcastles-postgres && docker compose up -d sandcastles-postgres
```

### Redis

```bash
docker compose pull sandcastles-redis && docker compose up -d sandcastles-redis
```

## 8. Monitoring

### Weekly report

Automatically generated Sundays at midnight Pacific and delivered via Telegram. View in dashboard at `/reports` or CLI:

```bash
sandcastles report
```

Manually trigger:

```bash
curl -sk -X POST https://localhost/v1/reports/generate -H "Authorization: Bearer $TOKEN"
```

### Cost tracking

```bash
sandcastles cost          # Today
sandcastles cost week     # This week
sandcastles cost month    # This month
```

Dashboard: `https://localhost/cost`

### Metrics

```bash
sandcastles metrics       # Today
sandcastles metrics week  # This week
```

Dashboard: `https://localhost/observability`

### Error rate

```bash
sandcastles logs --level error --limit 20
```

### Container resource usage

```bash
docker stats --no-stream
```

### Database size

```bash
docker compose exec -T sandcastles-postgres psql -U sandcastles -d sandcastles -c "SELECT pg_size_pretty(pg_database_size('sandcastles'))"
```
