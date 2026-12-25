-- SandCastles Migration 045: register DeepSeek hosted models.
--
-- Four entries land together so the dashboard's model picker, the
-- routing engine, and the cost dashboard all see them at once:
--
--   deepseek-v4         frontier non-reasoning (the V4 generation)
--   deepseek-chat       latest stable alias DeepSeek maintains; today
--                       this is the same as V4. Kept as a stable handle
--                       so callers can opt into "always latest"
--                       semantics without re-deploying.
--   deepseek-reasoner   chain-of-thought reasoning model (R-series)
--   deepseek-coder      code-tuned variant
--
-- Pricing reflects DeepSeek's published per-million rates as of this
-- migration. If they change, edit the cost columns in a follow-up
-- migration and the cost dashboard picks the new numbers up
-- automatically.
--
-- Fallback chain bottoms out at claude-haiku-4-5 - DeepSeek occasionally
-- has scheduled maintenance and the existing retryable-status path in
-- llm.ts walks the chain on HTTP 5xx without operator intervention.

INSERT INTO model_registry
  (name, provider, litellm_model, tier, capabilities, context_window,
   input_cost_per_million, output_cost_per_million, max_tokens,
   latency_tier, fallback, enabled)
VALUES
  ('deepseek-v4',       'deepseek', 'deepseek-v4',       'frontier',
   ARRAY['chat','tools','reasoning'],   131072,
   0.27, 1.10, 8192, 'medium', 'deepseek-chat',     true),

  ('deepseek-chat',     'deepseek', 'deepseek-chat',     'balanced',
   ARRAY['chat','tools'],                131072,
   0.27, 1.10, 8192, 'medium', 'claude-haiku-4-5',  true),

  ('deepseek-reasoner', 'deepseek', 'deepseek-reasoner', 'frontier',
   ARRAY['chat','reasoning','thinking'], 65536,
   0.55, 2.19, 8192, 'slow',   'claude-sonnet-4-6', true),

  ('deepseek-coder',    'deepseek', 'deepseek-coder',    'balanced',
   ARRAY['chat','code','tools'],         131072,
   0.27, 1.10, 8192, 'medium', 'claude-sonnet-4-6', true)
ON CONFLICT (name) DO UPDATE SET
  litellm_model           = EXCLUDED.litellm_model,
  tier                    = EXCLUDED.tier,
  capabilities            = EXCLUDED.capabilities,
  context_window          = EXCLUDED.context_window,
  input_cost_per_million  = EXCLUDED.input_cost_per_million,
  output_cost_per_million = EXCLUDED.output_cost_per_million,
  max_tokens              = EXCLUDED.max_tokens,
  latency_tier            = EXCLUDED.latency_tier,
  fallback                = EXCLUDED.fallback,
  enabled                 = EXCLUDED.enabled,
  updated_at              = NOW();
