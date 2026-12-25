-- SandCastles Migration 062: active-elapsed timing for agent runs.
--
-- Pre-fix: elapsed time was computed as `now - started_at` on the
-- frontend, which counts paused / awaiting_input / blocked time as
-- active runtime. Refresh + resume cycles also looked broken because
-- the resume endpoint cleared paused_at without recording how long
-- the run had been paused - so a run paused for 10 minutes resumed
-- with the original wall-clock baseline and the elapsed counter
-- silently jumped 10 minutes forward.
--
-- This migration adds total_paused_seconds. Every transition INTO a
-- paused state (paused / awaiting_input) sets paused_at = NOW().
-- Every transition OUT of a paused state accumulates `now - paused_at`
-- into total_paused_seconds and clears paused_at. Active elapsed is
-- then derived as:
--   completed → completed_at - started_at - total_paused_seconds
--   paused    → paused_at    - started_at - total_paused_seconds
--   running   → now          - started_at - total_paused_seconds
--
-- Default 0 is safe for all legacy rows: if paused_at is NULL the
-- formula collapses to wall-clock duration, which matches their
-- pre-migration behavior exactly.

ALTER TABLE agent_runs
  ADD COLUMN IF NOT EXISTS total_paused_seconds INTEGER NOT NULL DEFAULT 0;

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_total_paused_seconds_nonneg;
ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_total_paused_seconds_nonneg
  CHECK (total_paused_seconds >= 0);

COMMENT ON COLUMN agent_runs.total_paused_seconds IS
  'Cumulative seconds the run has spent in a paused/awaiting_input state. Used to compute active_elapsed_seconds = (completed|paused|now) - started_at - total_paused_seconds.';
