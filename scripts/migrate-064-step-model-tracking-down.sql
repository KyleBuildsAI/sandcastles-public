-- SandCastles Migration 064 - DOWN.
DROP INDEX IF EXISTS idx_agent_steps_model;
ALTER TABLE agent_steps DROP COLUMN IF EXISTS fallback_used;
ALTER TABLE agent_steps DROP COLUMN IF EXISTS model;
