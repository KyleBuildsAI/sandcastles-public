-- SandCastles Migration 043: Local-first routing (Builder Prompt 3 of 5).
--
-- Two related changes that must land together:
--
--   1. cost_log gains a `cloud_equivalent_cost_usd` column. Populated at
--      insert time when a row is the result of a local_first match: priced
--      against the rule's configured `unavailable_fallback` model at the
--      ACTUAL token counts of the local call. NULL when the rule did not
--      configure a fallback (excluded from the dashboard's savings sum).
--
--   2. Three local_first routing_rules seeded into the existing rules
--      table. Each carries a `prefer_local: true` condition flag plus a
--      size cap and tier guard, and an `unavailable_fallback` action that
--      names the cloud model used both as the live fallback when the
--      workstation is down AND as the savings reference price.
--
-- Privacy-required is sacred (Hard Rule 7): the router will hard-skip
-- prefer_local rules entirely when ctx.privacy === "required".

-- (1) Savings column ─────────────────────────────────────────────────────────
ALTER TABLE cost_log
  ADD COLUMN IF NOT EXISTS cloud_equivalent_cost_usd NUMERIC(10, 6);

COMMENT ON COLUMN cost_log.cloud_equivalent_cost_usd IS
  'For local_first-routed rows: the dollar amount the rule''s unavailable_fallback model would have cost at the actual token counts of this call. NULL when no fallback was configured. Excluded from the dashboard savings sum when NULL.';

-- (2) Seed local_first rules ────────────────────────────────────────────────
-- Priority space: existing rules use 10/50/60/1000. The local_first rules
-- sit between the orchestrator-planning rule (priority 10) and the
-- short-input-fast rule (priority 50) so they outrank tier-only routing
-- but never override the explicit orchestrator path.
INSERT INTO routing_rules (name, description, priority, condition, action, enabled) VALUES
  ('local-first-fast',
   'Route fast-tier requests under 4k input tokens to local-qwen3-4b when the workstation is up.',
   20,
   '{"prefer_local": true, "assistant_tier": "fast", "max_input_tokens": 4000}',
   '{"model": "local-qwen3-4b", "unavailable_fallback": "claude-haiku", "reason": "local-first: fast-tier short-input"}',
   true),

  ('local-first-balanced-coder',
   'Route balanced-tier code requests under 8k input tokens to local-qwen3-coder-30b when the workstation is up.',
   25,
   '{"prefer_local": true, "assistant_tier": "balanced", "capabilities_required": ["code"], "max_input_tokens": 8000}',
   '{"model": "local-qwen3-coder-30b", "unavailable_fallback": "claude-sonnet", "reason": "local-first: balanced-tier coder"}',
   true),

  ('local-first-balanced-default',
   'Route balanced-tier non-code requests under 4k input tokens to local-qwen3-4b when the workstation is up.',
   30,
   '{"prefer_local": true, "assistant_tier": "balanced", "max_input_tokens": 4000}',
   '{"model": "local-qwen3-4b", "unavailable_fallback": "claude-sonnet", "reason": "local-first: balanced-tier short-input"}',
   true)
ON CONFLICT (name) DO NOTHING;
