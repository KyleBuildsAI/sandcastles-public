-- SandCastles Migration 031: Add Gemini 3.1 models

INSERT INTO model_registry (name, provider, litellm_model, tier, capabilities, context_window, input_cost_per_million, output_cost_per_million, max_tokens, latency_tier, fallback, enabled)
VALUES
  ('gemini-3.1-pro',   'google', 'gemini-3.1-pro',   'frontier', ARRAY['chat','tools','vision','thinking'], 2000000, 2.50, 15.00, 8192, 'medium', 'gemini-3-pro',     true),
  ('gemini-3.1-flash', 'google', 'gemini-3.1-flash', 'fast',     ARRAY['chat','tools','vision'],            1000000, 0.50, 4.00,  8192, 'fast',   'gemini-2.5-flash', true),
  ('gemini-3-pro',     'google', 'gemini-3-pro',     'frontier', ARRAY['chat','tools','vision','thinking'], 2000000, 2.00, 12.00, 8192, 'medium', 'gemini-2.5-pro',   true)
ON CONFLICT (name) DO UPDATE SET
  litellm_model = EXCLUDED.litellm_model,
  tier = EXCLUDED.tier,
  capabilities = EXCLUDED.capabilities,
  context_window = EXCLUDED.context_window,
  input_cost_per_million = EXCLUDED.input_cost_per_million,
  output_cost_per_million = EXCLUDED.output_cost_per_million,
  max_tokens = EXCLUDED.max_tokens,
  latency_tier = EXCLUDED.latency_tier,
  fallback = EXCLUDED.fallback,
  enabled = EXCLUDED.enabled,
  updated_at = NOW();
