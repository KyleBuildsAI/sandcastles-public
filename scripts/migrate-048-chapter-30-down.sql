-- SandCastles Migration 048 (DOWN) - reverses the Chapter 30 schema.
--
-- Drop order matches the dependency graph:
--   trust_audit_log  → references trust_rules and tasks
--   trust_rules      → references tasks and projects
--   clarification_rounds → references tasks
--   tasks.plan_card_id FK → must drop before plan_cards
--   plan_cards       → references tasks
--   tasks columns    → drop
--   enums            → drop last (after every column that uses them is gone)
--
-- All DROPs are idempotent (IF EXISTS) so a half-applied UP can still
-- be rolled back without manual cleanup.

BEGIN;

-- 1. Audit log first (depends on trust_rules + tasks)
DROP TABLE IF EXISTS trust_audit_log;

-- 2. Trust rules (depends on tasks + projects)
DROP TABLE IF EXISTS trust_rules;

-- 3. Clarification rounds (depends on tasks)
DROP TABLE IF EXISTS clarification_rounds;

-- 4. Drop the plan_card_id back-reference FK before dropping plan_cards
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_plan_card_id_fkey;

-- 5. Plan cards
DROP TABLE IF EXISTS plan_cards;

-- 6. Drop the four new columns on tasks
ALTER TABLE tasks
  DROP COLUMN IF EXISTS plan_card_id,
  DROP COLUMN IF EXISTS confidence_score,
  DROP COLUMN IF EXISTS clarification_rounds,
  DROP COLUMN IF EXISTS lifecycle_phase;

-- Drop the index that referenced the column (Postgres auto-drops it
-- with the column, but be explicit for older PG versions).
DROP INDEX IF EXISTS idx_tasks_lifecycle_phase;

-- 7. Drop enums last (now that no column references them)
DROP TYPE IF EXISTS trust_event_type;
DROP TYPE IF EXISTS trust_effect;
DROP TYPE IF EXISTS trust_dimension;
DROP TYPE IF EXISTS trust_scope;
DROP TYPE IF EXISTS plan_card_status;
DROP TYPE IF EXISTS lifecycle_phase;

COMMIT;
