-- SandCastles Migration 051: per-run duration cap (v1.4.2)
--
-- Adds agent_runs.max_duration_seconds - a per-run wall-clock
-- ceiling expressed in seconds. NULL means "no cap" (legacy /
-- back-compat); new runs always have a value populated at
-- creation time, defaulting from
-- AGENT_CAPS_DEFAULT_MAX_DURATION_SECONDS (3600s / 1h).
--
-- The existing agents.timeout_minutes column is SUPERSEDED by this
-- new per-run cap. The check in checkGuards that compared elapsed
-- against agent.timeout_minutes is removed in v1.4.2; the column
-- itself stays for now (no destructive schema change in this work
-- item - operators may still consult it, and a follow-up cleanup
-- can drop it later).
--
-- Range: 5 minutes (300s) to 4 hours (14400s). Server validates at
-- run creation; the CHECK constraint is the last line of defense
-- against direct DB writes.
--
-- Idempotent. Safe to re-run.

BEGIN;

-- 1. Add the column. INT NULL - NULL means "no cap" for legacy rows.
ALTER TABLE agent_runs
  ADD COLUMN IF NOT EXISTS max_duration_seconds INT NULL;

-- 2. CHECK constraint enforcing the documented range. Allow NULL so
--    legacy rows stay valid; new rows must fall in [300, 14400].
ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_max_duration_seconds_range;
ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_max_duration_seconds_range
  CHECK (
    max_duration_seconds IS NULL
    OR (max_duration_seconds >= 300 AND max_duration_seconds <= 14400)
  );

-- 3. Backfill in-flight runs from the agent's existing
--    timeout_minutes so a runner that picks them up post-deploy
--    doesn't lose the previous wall-clock guard. Bounded to the
--    same 300-14400 range; clamped on either side. Completed /
--    failed / cancelled runs are skipped (they're done; the cap
--    is moot).
UPDATE agent_runs r
   SET max_duration_seconds = LEAST(14400, GREATEST(300, a.timeout_minutes * 60))
  FROM agents a
 WHERE r.agent_id = a.id
   AND r.max_duration_seconds IS NULL
   AND r.status IN ('pending', 'running', 'awaiting_input', 'paused')
   AND a.timeout_minutes IS NOT NULL;

-- 4. Column comment makes the supersedure explicit for anyone
--    inspecting the schema.
COMMENT ON COLUMN agent_runs.max_duration_seconds IS
  'Per-run wall-clock cap in seconds. v1.4.2+. NULL = no cap (legacy). Range 300-14400. Supersedes agents.timeout_minutes for runner enforcement.';

COMMIT;
