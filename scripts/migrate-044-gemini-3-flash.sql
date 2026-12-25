-- SandCastles Migration 044: register Gemini 3 Flash (free-tier with rate limits).
--
-- Pricing is set to $0/million in/out because Google currently exposes
-- this model under a free quota with rate limits - the cost dashboard
-- treats $0 rows the same way it treats LM Studio rows. If Google
-- introduces paid tiers later, update the cost-per-million columns and
-- nothing else has to change.
--
-- Fallback chain: gemini-3-flash → gemini-2.5-flash. When the free-tier
-- rate limit fires (HTTP 429), the existing retryable-status fallback
-- in services/api/src/lib/llm.ts walks to the next entry transparently.

INSERT INTO model_registry
  (name, provider, litellm_model, tier, capabilities, context_window,
   input_cost_per_million, output_cost_per_million, max_tokens,
   latency_tier, fallback, enabled)
VALUES
  ('gemini-3-flash', 'google', 'gemini-3-flash', 'fast',
   ARRAY['chat','tools','vision'], 1000000,
   0, 0, 8192,
   'fast', 'gemini-2.5-flash', true)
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
