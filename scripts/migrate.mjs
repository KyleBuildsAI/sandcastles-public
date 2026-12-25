#!/usr/bin/env node
// ============================================================================
// scripts/migrate.mjs  --  SandCastles database migration runner.
//
// Versioned, repeatable, idempotent migrations over the `schema_migrations`
// ledger. This is the single, standalone runner used by BOTH `npm run migrate`
// and the docker-compose `sandcastles-migrate` step.
//
// Migrations are plain SQL files in this directory named `migrate-NNN-*.sql`
// (forward) with an optional paired `migrate-NNN-*-down.sql` (rollback). Each
// applied file is recorded by filename in `public.schema_migrations`, so
// re-running is always safe: applied files are skipped.
//
// BASELINE: migrate-000-baseline-schema.sql + migrate-000-baseline-seed.sql
// capture the full current schema and reference data. migrate-000-baseline.
// manifest lists every pre-baseline migration the baseline subsumes.
//   - Fresh, empty database  -> the baseline is EXECUTED (schema then seed),
//     then every manifest file is recorded as applied (they are already
//     represented in the baseline), then any post-baseline migration runs.
//   - Existing database (schema already present) -> the baseline is RECORDED
//     as applied WITHOUT executing it (baseline/resolve). Guaranteed no-op.
//
// Commands:
//   up         (default) apply the baseline (or resolve it) + all pending
//   status     show applied / pending / baseline state, change nothing
//   down       roll back the most recent post-baseline migration (needs a
//              paired *-down.sql)
//   baseline   force-record the baseline + manifest as applied WITHOUT running
//              them (explicit adoption of an existing database)
//
// Connection: DATABASE_URL, else standard PG* environment variables.
// ============================================================================

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASELINE_SCHEMA = "migrate-000-baseline-schema.sql";
const BASELINE_SEED = "migrate-000-baseline-seed.sql";
const MANIFEST = "migrate-000-baseline.manifest";
// A table that exists only once the schema has been built. Its presence is how
// we tell an existing database (resolve the baseline) from a fresh one (run it).
const SENTINEL_TABLE = "model_registry";

// ── Locate the `pg` module in either the repo layout or the container layout ─
function loadPg() {
  const require = createRequire(import.meta.url);
  const candidates = [
    "pg",
    path.resolve(HERE, "node_modules", "pg"),
    path.resolve(HERE, "..", "node_modules", "pg"), // container: /app/scripts -> /app/node_modules
    path.resolve(HERE, "..", "services", "api", "node_modules", "pg"), // repo layout
  ];
  for (const c of candidates) {
    try {
      return require(c);
    } catch {
      /* try next */
    }
  }
  throw new Error(
    'Cannot locate the "pg" module. Run via `npm run migrate` (from services/api) ' +
      "or the docker-compose sandcastles-migrate service.",
  );
}
const { Client } = loadPg();

// ── Helpers ─────────────────────────────────────────────────────────────────
function listForwardMigrations() {
  return readdirSync(HERE)
    .filter((f) => /^migrate-.*\.sql$/.test(f))
    .filter((f) => !f.endsWith("-down.sql"))
    .filter((f) => f !== BASELINE_SCHEMA && f !== BASELINE_SEED)
    .sort();
}

function readManifest() {
  const p = path.join(HERE, MANIFEST);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

// Strip psql-only meta commands (e.g. \restrict / \unrestrict emitted by
// pg_dump 17). node-postgres cannot execute client meta commands.
function stripPsqlMeta(sql) {
  return sql
    .split("\n")
    .filter((line) => !/^\s*\\/.test(line))
    .join("\n");
}

function readSql(file) {
  return stripPsqlMeta(readFileSync(path.join(HERE, file), "utf8"));
}

async function ensureLedger(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS public.schema_migrations (
      filename   TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

async function getApplied(client) {
  const { rows } = await client.query("SELECT filename FROM public.schema_migrations");
  return new Set(rows.map((r) => r.filename));
}

async function record(client, filename) {
  await client.query(
    "INSERT INTO public.schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING",
    [filename],
  );
}

async function schemaPresent(client) {
  const { rows } = await client.query(
    "SELECT to_regclass($1) AS reg",
    [`public.${SENTINEL_TABLE}`],
  );
  return rows[0].reg !== null;
}

// Execute a migration file, then reset search_path (pg_dump output sets it to
// '' for the session, which would otherwise break later unqualified queries).
async function runSqlFile(client, file) {
  const sql = readSql(file);
  await client.query(sql);
  await client.query("SET search_path TO public");
}

function connect() {
  // Fail fast on missing/malformed config, same contract as the API service:
  // name exactly what is wrong and exit, never limp along with undefined config.
  const url = process.env.DATABASE_URL;
  const hasPgEnv = process.env.PGHOST || process.env.PGUSER || process.env.PGDATABASE;
  if (!url && !hasPgEnv) {
    process.stderr.write(
      "\n✖ Invalid configuration. Fix these environment variables (see .env.example), then restart:\n" +
      "  - DATABASE_URL: is required (Postgres connection string), or set PGHOST/PGUSER/PGDATABASE\n\n",
    );
    process.exit(1);
  }
  if (url && !/^postgres(ql)?:\/\//.test(url)) {
    process.stderr.write(
      "\n✖ Invalid configuration. Fix these environment variables (see .env.example), then restart:\n" +
      "  - DATABASE_URL: must be a postgresql:// connection URL\n\n",
    );
    process.exit(1);
  }
  const client = url ? new Client({ connectionString: url }) : new Client();
  return client;
}

// ── Baseline handling (shared by `up`) ──────────────────────────────────────
// Returns the set of applied filenames after the baseline is dealt with.
async function handleBaseline(client, applied) {
  if (applied.has(BASELINE_SCHEMA)) return applied; // already handled on a prior run

  if (await schemaPresent(client)) {
    // Existing database: the schema already carries everything the baseline
    // describes. Record it as applied WITHOUT executing it (no-op / resolve).
    await record(client, BASELINE_SCHEMA);
    await record(client, BASELINE_SEED);
    console.log(`  RESOLVE  baseline (schema already present) — recorded, not executed`);
  } else {
    // Fresh database: build the schema and seed from zero.
    console.log(`  APPLY    ${BASELINE_SCHEMA}`);
    await runSqlFile(client, BASELINE_SCHEMA);
    await record(client, BASELINE_SCHEMA);
    console.log(`  APPLY    ${BASELINE_SEED}`);
    await runSqlFile(client, BASELINE_SEED);
    await record(client, BASELINE_SEED);
  }

  // Every pre-baseline migration is already represented in the baseline.
  const manifest = readManifest();
  for (const f of manifest) await record(client, f);
  console.log(`  SUBSUME  ${manifest.length} pre-baseline migrations (recorded as applied)`);

  return getApplied(client);
}

// ── Commands ────────────────────────────────────────────────────────────────
async function cmdUp() {
  const client = connect();
  await client.connect();
  try {
    await ensureLedger(client);
    let applied = await getApplied(client);
    applied = await handleBaseline(client, applied);

    const pending = listForwardMigrations().filter((f) => !applied.has(f));
    if (pending.length === 0) {
      console.log("  up to date — no pending migrations");
    } else {
      for (const f of pending) {
        console.log(`  APPLY    ${f}`);
        await runSqlFile(client, f);
        await record(client, f);
      }
      console.log(`  applied ${pending.length} migration(s)`);
    }
    console.log("migrate: OK");
  } finally {
    await client.end();
  }
}

async function cmdStatus() {
  const client = connect();
  await client.connect();
  try {
    await ensureLedger(client);
    const applied = await getApplied(client);
    const present = await schemaPresent(client);
    const forward = listForwardMigrations();
    const pending = forward.filter((f) => !applied.has(f));
    const manifest = readManifest();

    console.log(`database schema present:     ${present ? "yes" : "no (fresh)"}`);
    console.log(`baseline recorded:           ${applied.has(BASELINE_SCHEMA) ? "yes" : "no"}`);
    console.log(`ledger entries (applied):    ${applied.size}`);
    console.log(`pre-baseline (manifest):     ${manifest.length}`);
    console.log(`forward migrations on disk:  ${forward.length}`);
    console.log(`pending:                     ${pending.length}`);
    if (pending.length) for (const f of pending) console.log(`  PENDING  ${f}`);
  } finally {
    await client.end();
  }
}

async function cmdDown() {
  const client = connect();
  await client.connect();
  try {
    await ensureLedger(client);
    const manifest = new Set(readManifest());
    // Most recently applied genuine post-baseline migration that has a -down.sql.
    const { rows } = await client.query(
      `SELECT filename FROM public.schema_migrations
       WHERE filename NOT IN ($1, $2)
       ORDER BY applied_at DESC, filename DESC`,
      [BASELINE_SCHEMA, BASELINE_SEED],
    );
    const target = rows
      .map((r) => r.filename)
      .find((f) => !manifest.has(f) && existsSync(path.join(HERE, f.replace(/\.sql$/, "-down.sql"))));

    if (!target) {
      console.log("nothing to roll back (no post-baseline migration with a paired *-down.sql)");
      return;
    }
    const down = target.replace(/\.sql$/, "-down.sql");
    console.log(`  REVERT   ${target}  (via ${down})`);
    await runSqlFile(client, down);
    await client.query("DELETE FROM public.schema_migrations WHERE filename = $1", [target]);
    console.log("migrate down: OK");
  } finally {
    await client.end();
  }
}

async function cmdBaseline() {
  const client = connect();
  await client.connect();
  try {
    await ensureLedger(client);
    await record(client, BASELINE_SCHEMA);
    await record(client, BASELINE_SEED);
    const manifest = readManifest();
    for (const f of manifest) await record(client, f);
    console.log(
      `baseline adopted: recorded baseline + ${manifest.length} pre-baseline migrations as applied (nothing executed)`,
    );
  } finally {
    await client.end();
  }
}

// ── Entry point ─────────────────────────────────────────────────────────────
const cmd = (process.argv[2] || "up").toLowerCase();
const commands = { up: cmdUp, status: cmdStatus, down: cmdDown, baseline: cmdBaseline };
const run = commands[cmd];
if (!run) {
  console.error(`unknown command: ${cmd}\nusage: migrate.mjs [up|status|down|baseline]`);
  process.exit(2);
}
run().catch((err) => {
  console.error(`\nmigrate ${cmd}: FAILED`);
  console.error(err.message || err);
  process.exit(1);
});
