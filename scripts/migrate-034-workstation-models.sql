-- SandCastles Migration 034: Workstation routing dimension + LM Studio models
-- Adds requires_workstation + privacy_tier columns to model_registry and seeds
-- the 11 chat models + 1 embedding model exposed by the LM Studio daemon on
-- the gaming workstation.

ALTER TABLE model_registry ADD COLUMN IF NOT EXISTS requires_workstation BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE model_registry ADD COLUMN IF NOT EXISTS privacy_tier TEXT NOT NULL DEFAULT 'cloud';

-- Seed LM Studio models. Cost = 0 (electricity only). Tier = balanced for the
-- mid-size models, fast for the tiny ones, frontier for the 70B class.
-- No fallback: workstation models do not silently degrade to cloud.
INSERT INTO model_registry
  (name, provider, litellm_model, tier, capabilities, context_window,
   input_cost_per_million, output_cost_per_million, max_tokens, latency_tier,
   fallback, enabled, requires_workstation, privacy_tier)
VALUES
  ('local-llama-3.3-70b',       'lm_studio', 'local-llama-3.3-70b',       'frontier', ARRAY['chat'],          131072, 0, 0, 8192, 'slow',   NULL, true, true, 'local'),
  ('local-qwen3-coder-30b',     'lm_studio', 'local-qwen3-coder-30b',     'balanced', ARRAY['chat','tools'],  262144, 0, 0, 8192, 'medium', NULL, true, true, 'local'),
  ('local-qwen3.6-35b-a3b',     'lm_studio', 'local-qwen3.6-35b-a3b',     'balanced', ARRAY['chat','tools'],  131072, 0, 0, 8192, 'medium', NULL, true, true, 'local'),
  ('local-devstral-small-2507', 'lm_studio', 'local-devstral-small-2507', 'balanced', ARRAY['chat','tools'],  131072, 0, 0, 8192, 'medium', NULL, true, true, 'local'),
  ('local-ernie-4.5-21b-a3b',   'lm_studio', 'local-ernie-4.5-21b-a3b',   'balanced', ARRAY['chat'],          131072, 0, 0, 8192, 'medium', NULL, true, true, 'local'),
  ('local-gpt-oss-20b',         'lm_studio', 'local-gpt-oss-20b',         'balanced', ARRAY['chat'],          131072, 0, 0, 8192, 'medium', NULL, true, true, 'local'),
  ('local-deepseek-r1-qwen3-8b','lm_studio', 'local-deepseek-r1-qwen3-8b','fast',     ARRAY['chat','reasoning'], 131072, 0, 0, 8192, 'fast', NULL, true, true, 'local'),
  ('local-gemma-3n-e4b',        'lm_studio', 'local-gemma-3n-e4b',        'fast',     ARRAY['chat'],          32768,  0, 0, 8192, 'fast',   NULL, true, true, 'local'),
  ('local-qwen3-4b',            'lm_studio', 'local-qwen3-4b',            'fast',     ARRAY['chat'],          131072, 0, 0, 8192, 'fast',   NULL, true, true, 'local'),
  ('local-qwen3-4b-thinking',   'lm_studio', 'local-qwen3-4b-thinking',   'fast',     ARRAY['chat','reasoning'], 131072, 0, 0, 8192, 'fast', NULL, true, true, 'local'),
  ('local-lfm2-1.2b',           'lm_studio', 'local-lfm2-1.2b',           'fast',     ARRAY['chat'],          32768,  0, 0, 4096, 'fast',   NULL, true, true, 'local'),
  ('local-nomic-embed',         'lm_studio', 'local-nomic-embed',         'fast',     ARRAY['embedding'],     8192,   0, 0, 8192, 'fast',   NULL, true, true, 'local')
ON CONFLICT (name) DO UPDATE SET
  litellm_model = EXCLUDED.litellm_model,
  tier = EXCLUDED.tier,
  requires_workstation = EXCLUDED.requires_workstation,
  privacy_tier = EXCLUDED.privacy_tier,
  enabled = EXCLUDED.enabled,
  updated_at = NOW();
