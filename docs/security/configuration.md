# Validated configuration

The API validates its whole environment at startup and **fails fast** with a
precise message if anything required is missing or malformed. No service runs
with undefined config.

## Where it lives

- `services/api/src/lib/config/env.ts` - the single source of truth. A zod
  schema over `process.env`, parsed once at import. Import `config` from here
  instead of reading `process.env` directly:
  ```ts
  import { config } from "./lib/config/env.js";
  new Pool({ connectionString: config.DATABASE_URL });
  ```
- `config/sandcastles.yaml` (via `loader.ts`) still supplies non-secret
  defaults; env always wins. The config module runs the YAML hydration first,
  then validates, so YAML-provided values are validated too.

## What is required (fail-fast)

Missing or malformed => the process names the offending vars and exits 1:

- `DATABASE_URL` - must be a `postgresql://` URL
- `REDIS_URL` - must be a `redis://` (or `rediss://`) URL
- `JWT_SECRET` - at least 32 characters
- `LITELLM_API_KEY` - at least 8 characters

Optional secrets are format-checked only when set (e.g. `ANTHROPIC_API_KEY`
must start with `sk-ant-`, `TELEGRAM_BOT_TOKEN` must match the BotFather shape,
`SENTRY_DSN` must be a DSN URL). Tuning knobs are typed and bounded
(`SANDBOX_NETWORK` is `none|bridge|host`, `PORT` is 1-65535, ...). Full list and
placeholders: `.env.example`.

The error message names variables and the rule they broke; it **never prints
the value** (connection strings and keys embed secrets). Example:

```
✖ Invalid configuration. Fix these environment variables (see .env.example), then restart:
  - DATABASE_URL: must be a postgresql:// connection URL
  - JWT_SECRET: must be at least 32 characters (use a long random string)
  - LITELLM_API_KEY: is required (LiteLLM master key)
```

The one-shot migration runner (`scripts/migrate.mjs`) applies the same
fail-fast contract for `DATABASE_URL`.

## Migration scope (which reads were routed through `config`)

Every secret-bearing and startup-critical read now imports from the validated
config module: database, redis, queue, auth (`JWT_SECRET`/`JWT_EXPIRY`), the
LLM gateway (`LITELLM_URL`/`LITELLM_API_KEY`/`LOG_PROMPTS`), embeddings, the
logger (`LOG_LEVEL`/`SERVICE_NAME`), Sentry (`SENTRY_DSN`), web push (VAPID),
the code-execution sandbox (`SANDBOX_*`), the Telegram token (all read sites),
and the server port.

The remaining `process.env` reads are optional, inline-defaulted tuning knobs
(agent timeouts, skill ceilings, report cadences, feature flags). They are safe
as-is: absent them the code uses its documented default, and the schema still
validates the security-relevant ones centrally. Routing the long tail through
`config` is a mechanical follow-up with no security impact, tracked separately
to avoid a large low-value diff in this change.

## Test-safety

Under a test runner (`node --test` sets `NODE_TEST_CONTEXT`, or `VITEST`, or
`NODE_ENV=test`, or `SC_SKIP_CONFIG_VALIDATION=1`) validation still runs and
reports but does not call `process.exit`; `config` falls back to a lenient
parse so suites that have not set every production var can still import modules.
