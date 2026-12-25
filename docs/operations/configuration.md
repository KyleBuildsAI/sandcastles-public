# SandCastles Configuration

Non-secret application settings live in `config/sandcastles.yaml`. The
loader at `services/api/src/lib/config/loader.ts` runs as the **first
executable line** of the API server bootstrap (`services/api/src/index.ts`)
and hydrates env vars from the YAML - but only when the env var isn't
already set.

## Precedence

```
docker-compose env / shell env  >  config/sandcastles.yaml  >  in-code default
```

Env vars **always win** on conflict. Operator workflows that inject env
(docker-compose, CI, ad-hoc shell exports) keep working unchanged.

## What goes in YAML

Every setting a human might reasonably want to tweak:
- limits and thresholds (memory caps, token ceilings, timeouts)
- model names and routing flags
- feature toggles (`fact_extraction_enabled`, `recall.gemini_enabled`)
- non-secret endpoint URLs (`litellm.url`, gmail SMTP/IMAP hosts)
- container-internal paths (`workspace_dir`, `projects_dir`)

## What stays out

Secrets - they NEVER appear in the YAML:
- API keys (`*_API_KEY`)
- Tokens (`*_TOKEN`, `JWT_SECRET`)
- Passwords (`*_PASSWORD`, `GMAIL_APP_PASSWORD`, `DATABASE_URL` and
  `REDIS_URL` because they embed passwords)
- VAPID private key
- Anything under HashiCorp Vault per Chapter 18

Deployment-specific values that change per environment also stay env-only:
- `CORS_ORIGIN`, `DASHBOARD_URL`, `SERVER_IP`, `POSTGRES_CONTAINER`,
  `HOSTNAME`, `HOME`
- Telegram identifiers (`TELEGRAM_OWNER_CHAT_ID`, `TELEGRAM_ALLOWED_USER`)
- Gmail account address (`GMAIL_ADDRESS`), Google calendar id
- Google service-account file path

## Mapping

Deterministic dotted-to-env. Replace dots with underscores, uppercase
the result.

| YAML key | Env var |
|---|---|
| `recall.gemini_enabled` | `RECALL_GEMINI_ENABLED` |
| `recall.summarizer.primary_model` | `RECALL_SUMMARIZER_PRIMARY_MODEL` |
| `skills.external_directories` | `SKILLS_EXTERNAL_DIRECTORIES` |
| `memory.core_char_limit` | `MEMORY_CORE_CHAR_LIMIT` |
| `gmail.imap_host` | `GMAIL_IMAP_HOST` |

Type serialization:
- strings → as-is
- numbers / booleans → stringified (`true` / `false`, `2200`)
- arrays of scalars → comma-joined (matches the
  `SKILLS_EXTERNAL_DIRECTORIES` convention from Prompt 6)
- nested objects → recursively flattened
- arrays of objects → unsupported; loader records an error and continues

## Path safety

The loader resolves the YAML's path with `realpath` and refuses any
file that doesn't live under `process.cwd()`, `/app`, or
`/opt/sandcastles`. This prevents accidental loading of
`/etc/sandcastles.yaml` or similar attacker-controlled paths.

`SANDCASTLES_CONFIG_PATH` overrides the default location, but is still
subject to the safety check.

Tests inject `additionalAllowedRoots: [tmpdir()]` to authorize fixture
locations; production callers never use this.

## Adding a new setting

1. Add it to `config/sandcastles.yaml` under the appropriate section.
2. Continue reading it via `process.env.FOO` at the call site (no
   typed config object - that's a future cleanup).
3. Document the YAML key + env name pair in this file's mapping table
   if it's interesting.

That's it. The loader picks it up at next API restart.

## Dropping a setting

1. Remove from `config/sandcastles.yaml`.
2. Remove the `process.env.FOO` reads at call sites.
3. Remove from `.env.example` if it was a documented secret/override.

## Current key inventory

See `config/sandcastles.yaml` for the authoritative list. The live
container reports the count at startup:

```
{"component":"config","msg":"config_loaded","loaded":true,
 "source_path":"/app/config/sandcastles.yaml",
 "hydrated_keys":N,"skipped_keys":M,"errors_count":0}
```

`hydrated_keys` are leaves the YAML set (env was empty); `skipped_keys`
are leaves where env already had a value (docker-compose injection
typically dominates here).

## What this loader does NOT do

- No typed config object (Zod / pydantic). Out of scope.
- No hot reload. Restart the container.
- No environment-specific overlays (`sandcastles.dev.yaml`). Out of
  scope.
- No `__` double-underscore env override syntax. Single underscore,
  deterministic.
- No reload signal. Out of scope.

These are deliberate non-goals from Prompt 8. Future work may revisit
them; until then, env vars win on conflict and that's the entire
override surface.
