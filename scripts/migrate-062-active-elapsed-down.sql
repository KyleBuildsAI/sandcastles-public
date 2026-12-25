-- SandCastles Migration 062 - DOWN.
ALTER TABLE agent_runs DROP CONSTRAINT IF EXISTS agent_runs_total_paused_seconds_nonneg;
ALTER TABLE agent_runs DROP COLUMN IF EXISTS total_paused_seconds;
