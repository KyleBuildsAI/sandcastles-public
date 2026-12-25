# Database Migrations

SandCastles uses versioned, repeatable SQL migrations over a single
`schema_migrations` ledger. There are no ad hoc schema edits: every schema or
seed change is a numbered SQL file that the runner applies exactly once and
records by filename, so re-running is always safe.

The database is PostgreSQL 17 with the `pgvector` extension.

## The pieces

| Path | Role |
|---|---|
| `scripts/migrate.mjs` | The runner. Standalone Node script using `pg`. Used by both `npm run migrate` and the compose `sandcastles-migrate` step. |
| `scripts/migrate-000-baseline-schema.sql` | Baseline: the full current schema (113 tables + `pgvector`), captured with `pg_dump --schema-only`. |
| `scripts/migrate-000-baseline-seed.sql` | Baseline: reference/catalog data (tools, model registry, agents, assistants, routing, app config). `ON CONFLICT DO NOTHING`. |
| `scripts/migrate-000-baseline.manifest` | The list of pre-baseline migrations the baseline subsumes. |
| `scripts/migrate-NNN-<name>.sql` | Forward migrations, applied in filename order. |
| `scripts/migrate-NNN-<name>-down.sql` | Optional paired rollback for a forward migration. |
| `scripts/make-baseline.sh` | Regenerates the three baseline files from a running database (read-only). |
| `schema_migrations` table | The ledger: `filename TEXT PRIMARY KEY, applied_at TIMESTAMPTZ`. |

## How the baseline works

The baseline captures the complete current schema and reference data in one
place so a fresh install does not have to replay 159 historical migrations.

- **Fresh, empty database:** the runner executes the baseline schema, then the
  baseline seed, then records every migration in the manifest as applied
  (their effects are already in the baseline), then applies any migration newer
  than the baseline.
- **Existing database (schema already present):** the runner records the
  baseline as applied **without executing it**, then records the manifest.
  This is a guaranteed no-op: it changes zero schema objects. Detection is by
  the presence of the `model_registry` table.

New migrations are always numbered **above** the baseline (start at the next
free number after the highest existing `migrate-NNN`) and are never added to the
manifest.

## Apply migrations

`npm run migrate` reads `DATABASE_URL` (or standard `PG*` env vars).

```bash
# From services/api
npm run migrate           # apply the baseline (or resolve it) + all pending
npm run migrate:status    # show applied / pending / baseline state, change nothing
npm run migrate:down      # roll back the most recent post-baseline migration
npm run migrate:baseline  # record the baseline as applied WITHOUT running it
```

You can also call the runner directly:

```bash
DATABASE_URL=postgresql://user:pass@host:5432/db node scripts/migrate.mjs status
```

In Docker, migrations run automatically. `docker compose up` starts a one-shot
`sandcastles-migrate` service that runs `migrate.mjs up` after Postgres is
healthy and before the API starts (`sandcastles-api` depends on it with
`condition: service_completed_successfully`). A fresh install therefore builds
the whole schema from zero with no manual step.

## Create a new migration

1. Add `scripts/migrate-<NNN>-<short-name>.sql`, where `<NNN>` is the next free
   number above the current highest. Write plain SQL. Prefer idempotent forms
   (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`,
   `INSERT ... ON CONFLICT DO NOTHING`) so a partial re-run is safe.
2. Optionally add `scripts/migrate-<NNN>-<short-name>-down.sql` with the inverse
   (drop the column/table, delete the seed rows) to support rollback.
3. Apply with `npm run migrate` (or it runs on the next `docker compose up`).

Do not edit an already-applied migration. Once a file is in the ledger, its
content is frozen; change the schema with a new higher-numbered migration.

Note on Drizzle: `services/api/src/db/schema.ts` is schema-as-code for the
onboarded tables. `npx drizzle-kit generate` emits SQL into
`services/api/drizzle/`; copy that SQL into a new `scripts/migrate-NNN-*.sql`
file so the ledger stays the single migration system. Drizzle Kit is not the
runner.

## Roll back

`npm run migrate:down` reverts the most recently applied **post-baseline**
migration that has a paired `*-down.sql`, then removes it from the ledger. Run
it again to step back further.

The baseline itself is not rolled back by `down` (that would drop the entire
database). To rebuild from zero, discard the database (for Docker, remove the
`sandcastles-postgres-data` volume) and run the migration again.

## Regenerate the baseline

Squash accumulated migrations into a new baseline when the count grows large.
From a container that can reach Postgres:

```bash
scripts/make-baseline.sh          # rewrites the three migrate-000-baseline-* files
```

This runs `pg_dump` read-only against the live database; it writes nothing to
the source. Commit the regenerated files. The manifest is rebuilt to subsume
every current `migrate-*.sql`.

## Adoption notes (2026-07-14)

The baseline was cut from the live database (114 tables, `pgvector`, 147 ledger
entries). At capture time the working branch carried 15 forward migrations that
live had applied under different filenames, and live carried 3 migrations
(`ideas`, `vault`, `workflow-packs`) whose files live on other branches. Every
one of those migrations' tables and columns is already present in live's schema,
so the baseline (taken from live) is a faithful superset and the manifest
subsumes them all. This is why adoption against the existing database is a
verified no-op.

### Verification performed

- **No-op against a copy of the existing DB:** loaded a schema+ledger copy of
  live into a throwaway Postgres, ran the runner. Result: baseline resolved
  (recorded, not executed), 0 pending, and a `pg_dump --schema-only` diff before
  vs after was empty (zero schema changes), exit 0.
- **Fresh install from zero:** ran the runner against an empty Postgres. Result:
  114 tables + `pgvector` built, seed present (model_registry 203, tools 50,
  tool_permissions 246, agents 22, assistants 6, routing_rules 12,
  media_models 10). The real API image booted against it: `/health`,
  `/health/db`, and `/health/redis` all returned ok. The fresh schema matched
  live exactly except three CHECK constraints, which Postgres re-serialized in
  an equivalent canonical form after the dump round-trip (identical enforced
  values, a known cosmetic `pg_dump` artifact).
