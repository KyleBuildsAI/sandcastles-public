-- SandCastles Migration 061 - DOWN.
ALTER TABLE agent_runs DROP CONSTRAINT IF EXISTS agent_runs_max_iterations_range;
ALTER TABLE agent_runs DROP CONSTRAINT IF EXISTS agent_runs_max_cost_usd_range;
ALTER TABLE agent_runs DROP COLUMN IF EXISTS max_iterations;
ALTER TABLE agent_runs DROP COLUMN IF EXISTS max_cost_usd;
