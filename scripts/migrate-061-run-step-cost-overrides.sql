-- SandCastles Migration 061: per-run max_iterations + max_cost_usd overrides.
--
-- Pre-fix: the RunDialog's "Max Steps" and "Max Cost" inputs were sent
-- but silently dropped - agent_runs had no per-run override columns,
-- so the runner read agent.max_iterations / agent.max_cost_usd and
-- the user's choices were ignored. Migration 051 added the duration
-- override but the step+cost path was never wired up.
--
-- This adds two nullable columns. NULL means "fall through to the
-- agent default" so legacy rows are unchanged. New rows populate the
-- column from the request body when provided, otherwise leave NULL
-- (effectiveCaps treats NULL as "use agent default").
--
-- Range constraints mirror the UI bounds (Max Steps 1-200, Max Cost
-- 0.01-50.00) so an out-of-range request fails fast at the DB rather
-- than letting an unbounded value reach the runner.

ALTER TABLE agent_runs
  ADD COLUMN IF NOT EXISTS max_iterations INTEGER;

ALTER TABLE agent_runs
  ADD COLUMN IF NOT EXISTS max_cost_usd NUMERIC(10, 4);

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_max_iterations_range;
ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_max_iterations_range
  CHECK (max_iterations IS NULL OR (max_iterations >= 1 AND max_iterations <= 500));

ALTER TABLE agent_runs
  DROP CONSTRAINT IF EXISTS agent_runs_max_cost_usd_range;
ALTER TABLE agent_runs
  ADD CONSTRAINT agent_runs_max_cost_usd_range
  CHECK (max_cost_usd IS NULL OR (max_cost_usd >= 0.0001 AND max_cost_usd <= 1000));

COMMENT ON COLUMN agent_runs.max_iterations IS
  'Per-run override of agent.max_iterations. NULL = use agent default.';
COMMENT ON COLUMN agent_runs.max_cost_usd IS
  'Per-run override of agent.max_cost_usd. NULL = use agent default.';
