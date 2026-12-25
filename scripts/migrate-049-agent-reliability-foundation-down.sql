-- SandCastles Migration 049 (DOWN)
--
-- Reverses the changes from migrate-049-agent-reliability-foundation.sql.
-- Operator-driven only (the deploy ledger never runs *-down.sql files).
--
-- Notes:
--   - Postgres can't DROP a single enum value safely with running rows.
--     If any task has lifecycle_phase = 'blocked', this DOWN will fail.
--     Operator must first move those rows to another phase (e.g.
--     'failed') before running this DOWN.
--   - The agent.tools[] sweep is NOT reversed automatically - the prior
--     state included two unimplemented tool names. Reversing would
--     re-introduce the bug. If web_search / shell_exec ship, restore
--     them with a forward migration that knows the canonical agent
--     mapping.

BEGIN;

-- 1. Restore the prior tasks.status CHECK constraint (no 'blocked').
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_status_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_status_check
  CHECK (status IN (
    'received', 'planning', 'queued', 'executing', 'awaiting_input',
    'reviewing', 'completed', 'failed', 'cancelled'
  ));

-- 2. Removing an enum value safely requires recreating the type. Skipped
--    here - operator workflow is to leave 'blocked' in the enum and
--    simply stop using it. If full removal is required, run a manual
--    type-recreation script.

COMMIT;
