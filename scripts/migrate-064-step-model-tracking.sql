-- SandCastles Migration 064: per-step model tracking.
--
-- Pre-fix: when an agent ran, the dashboard had no way to show
-- WHICH model was actually doing the thinking. The runner passed
-- modelForRun to chatCompletion, the LLM layer resolved it (often
-- through a fallback chain), but the resolved model never made it
-- back to agent_steps. Result: every UI surface had to either
-- inherit from agent.model (the static default) or run.context
-- .model_override (the user's per-run pick) - neither reflects what
-- LiteLLM actually answered with after fallback routing.
--
-- This adds two columns to agent_steps:
--   - model         TEXT    - the model name LiteLLM resolved to
--   - fallback_used BOOLEAN - true when the primary failed and the
--                             call came back via the fallback chain
--
-- Both nullable / default false so legacy rows stay untouched. The
-- runner stamps them on every think/act/replan step that involves
-- an LLM call. The Run Detail GET handler aggregates them into
-- requested_model / active_model / models_used[] / any_fallback_used
-- for the UI.

ALTER TABLE agent_steps
  ADD COLUMN IF NOT EXISTS model TEXT;

ALTER TABLE agent_steps
  ADD COLUMN IF NOT EXISTS fallback_used BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_agent_steps_model ON agent_steps(model)
  WHERE model IS NOT NULL;

COMMENT ON COLUMN agent_steps.model IS
  'Resolved model name LiteLLM answered with on this step (post-fallback). NULL for non-LLM steps and legacy rows.';
COMMENT ON COLUMN agent_steps.fallback_used IS
  'TRUE when this step came back via the fallback chain rather than the primary. Surfaces a "Fallback model used" indicator in the UI.';
