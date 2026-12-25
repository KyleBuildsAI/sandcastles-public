-- SandCastles Migration 051 (DOWN)
--
-- Reverses migrate-051-run-duration-cap.sql. Operator-driven only;
-- the deploy ledger never runs *-down.sql files.
--
-- Drops the CHECK constraint and the max_duration_seconds column.
-- The runner-side enforcement is gated behind the column existing,
-- so removing it cleanly disables the cap. Any in-flight runs that
-- relied on the column will fall back to having no wall-clock guard
-- (post-v1.4.2 the agent.timeout_minutes path is no longer wired).

BEGIN;

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_max_duration_seconds_range;

ALTER TABLE agent_runs
  DROP COLUMN IF EXISTS max_duration_seconds;

COMMIT;
