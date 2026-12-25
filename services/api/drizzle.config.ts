/**
 * Drizzle Kit config.
 *
 * Adoption model (Phase 2 of the architecture upgrade):
 *  - src/db/schema.ts is the schema-as-code source of truth for the tables
 *    that have been onboarded (introspected from the live DB as a baseline).
 *  - New tables/columns for onboarded domains are declared in schema.ts, then
 *    `npx drizzle-kit generate` emits plain SQL into ./drizzle; copy that SQL
 *    into scripts/migrate-NNN-<name>.sql so the existing migration runner
 *    schema_migrations ledger stays the ONE migration system.
 *  - Not-yet-onboarded tables keep their hand-written migrations; onboard them
 *    by re-running `npx drizzle-kit pull` with a widened tablesFilter.
 *
 * DATABASE_URL comes from the environment (same var the API uses).
 */
import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "",
  },
  // Onboarded domains only (curator + the tables it touches). Widen as more
  // modules convert; full-catalog introspection is deliberately incremental.
  tablesFilter: ["curator_config", "curator_log", "conversations", "projects", "schedules"],
});
