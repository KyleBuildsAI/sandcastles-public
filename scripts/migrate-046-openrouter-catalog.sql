-- SandCastles Migration 046: register OpenRouter catalog entries.
--
-- Three groups of rows seeded in one migration so they land together
-- (no half-state where the LiteLLM gateway has aliases the registry
-- doesn't know about):
--
--   1. OpenRouter MIRRORS for direct-API rows (or-claude-sonnet,
--      or-claude-opus, or-gpt-5, or-gemini-pro, or-deepseek-chat,
--      etc.). These exist purely so that direct-API rows can chain
--      their `fallback` column through OpenRouter when the direct
--      provider rate-limits or 5xx's. Migration 047 will flip the
--      direct-API rows to point here.
--
--   2. FREE 2026 OPENROUTER MODELS (12 entries). Cost columns set to
--      $0/$0 so the cost dashboard counts them as zero-cost the same
--      way it counts local-workstation rows. The dashboard's model
--      picker uses the $0/$0 + provider='openrouter' combination to
--      surface a "Free" badge (services/dashboard).
--
--   3. CURATED 2026 FRONTIER PAID OPENROUTER MODELS that don't have
--      a direct-API equivalent we already wired. Adds breadth to the
--      model picker without bloating the registry.
--
-- The `litellm_model` column matches the model_name used in
-- config/litellm/config.yaml so the router → gateway → upstream
-- handoff is direct.

-- (1) Direct-API mirrors via OpenRouter ─────────────────────────────────────
INSERT INTO model_registry
  (name, provider, litellm_model, tier, capabilities, context_window,
   input_cost_per_million, output_cost_per_million, max_tokens,
   latency_tier, fallback, enabled)
VALUES
  ('or-claude-opus',    'openrouter', 'or-claude-opus',    'frontier',
   ARRAY['chat','tools','vision','thinking'], 1000000,
   5.00, 25.00, 8192, 'slow',   NULL, true),

  ('or-claude-sonnet',  'openrouter', 'or-claude-sonnet',  'balanced',
   ARRAY['chat','tools','vision'],            1000000,
   3.00, 15.00, 8192, 'medium', 'or-claude-haiku', true),

  ('or-claude-haiku',   'openrouter', 'or-claude-haiku',   'fast',
   ARRAY['chat','tools','vision'],            200000,
   1.00, 5.00,  8192, 'fast',   NULL, true),

  ('or-gpt-5',          'openrouter', 'or-gpt-5',          'frontier',
   ARRAY['chat','tools','vision','thinking'], 1050000,
   5.00, 30.00, 8192, 'medium', 'or-gpt-5-mini', true),

  ('or-gpt-5-mini',     'openrouter', 'or-gpt-5-mini',     'fast',
   ARRAY['chat','tools','vision'],            400000,
   0.75, 4.50,  8192, 'fast',   NULL, true),

  ('or-gemini-pro',     'openrouter', 'or-gemini-pro',     'frontier',
   ARRAY['chat','tools','vision','thinking'], 1048576,
   2.00, 12.00, 8192, 'medium', 'or-gemini-flash', true),

  ('or-gemini-flash',   'openrouter', 'or-gemini-flash',   'fast',
   ARRAY['chat','tools','vision'],            1048576,
   0.50, 3.00,  8192, 'fast',   NULL, true),

  ('or-deepseek-chat',  'openrouter', 'or-deepseek-chat',  'balanced',
   ARRAY['chat','tools'],                     1048576,
   0.14, 0.28,  8192, 'medium', NULL, true)
ON CONFLICT (name) DO UPDATE SET
  provider                = EXCLUDED.provider,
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

-- (2) Free 2026 OpenRouter models ───────────────────────────────────────────
-- Pricing $0/$0; provider='openrouter'; fall back to or-claude-haiku when
-- the free tier rate-limits (which it will). Names use the `or-free-`
-- prefix so they're trivially filterable in the dashboard.
INSERT INTO model_registry
  (name, provider, litellm_model, tier, capabilities, context_window,
   input_cost_per_million, output_cost_per_million, max_tokens,
   latency_tier, fallback, enabled)
VALUES
  ('or-free-nemotron-3-nano-omni-30b', 'openrouter', 'or-free-nemotron-3-nano-omni-30b', 'fast',     ARRAY['chat','vision','reasoning'], 256000,  0, 0, 8192, 'fast',   'or-claude-haiku', true),
  ('or-free-nemotron-3-super-120b',    'openrouter', 'or-free-nemotron-3-super-120b',    'frontier', ARRAY['chat','reasoning'],          131072,  0, 0, 8192, 'medium', 'or-claude-haiku', true),
  ('or-free-gemma-4-26b',              'openrouter', 'or-free-gemma-4-26b',              'balanced', ARRAY['chat','tools'],              262144,  0, 0, 8192, 'medium', 'or-gemini-flash', true),
  ('or-free-gemma-4-31b',              'openrouter', 'or-free-gemma-4-31b',              'balanced', ARRAY['chat','tools'],              262144,  0, 0, 8192, 'medium', 'or-gemini-flash', true),
  ('or-free-ling-2.6-1t',              'openrouter', 'or-free-ling-2.6-1t',              'frontier', ARRAY['chat','reasoning'],          262144,  0, 0, 8192, 'slow',   'or-claude-haiku', true),
  ('or-free-hy3-preview',              'openrouter', 'or-free-hy3-preview',              'balanced', ARRAY['chat'],                      131072,  0, 0, 8192, 'medium', 'or-claude-haiku', true),
  ('or-free-qianfan-ocr-fast',         'openrouter', 'or-free-qianfan-ocr-fast',         'fast',     ARRAY['chat','vision'],             65536,   0, 0, 8192, 'fast',   'or-claude-haiku', true),
  ('or-free-minimax-m2.5',             'openrouter', 'or-free-minimax-m2.5',             'balanced', ARRAY['chat','tools'],              200000,  0, 0, 8192, 'medium', 'or-claude-haiku', true),
  ('or-free-lfm-2.5-1.2b-instruct',    'openrouter', 'or-free-lfm-2.5-1.2b-instruct',    'fast',     ARRAY['chat'],                      32768,   0, 0, 8192, 'fast',   'or-claude-haiku', true),
  ('or-free-lfm-2.5-1.2b-thinking',    'openrouter', 'or-free-lfm-2.5-1.2b-thinking',    'fast',     ARRAY['chat','reasoning'],          32768,   0, 0, 8192, 'fast',   'or-claude-haiku', true),
  ('or-free-laguna-xs.2',              'openrouter', 'or-free-laguna-xs.2',              'fast',     ARRAY['chat','code'],               131072,  0, 0, 8192, 'fast',   'or-claude-haiku', true),
  ('or-free-laguna-m.1',               'openrouter', 'or-free-laguna-m.1',               'balanced', ARRAY['chat','code'],               131072,  0, 0, 8192, 'medium', 'or-claude-haiku', true)
ON CONFLICT (name) DO UPDATE SET
  provider                = EXCLUDED.provider,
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

-- (3) Curated 2026 frontier paid OpenRouter models ─────────────────────────
-- These don't have a direct-API equivalent we already wire (no Qwen, Kimi,
-- GLM, Mimo direct keys). Pricing as published by the catalog at this
-- migration's run; re-run scripts/sync-openrouter-models.sh to refresh.
INSERT INTO model_registry
  (name, provider, litellm_model, tier, capabilities, context_window,
   input_cost_per_million, output_cost_per_million, max_tokens,
   latency_tier, fallback, enabled)
VALUES
  ('or-qwen3.6-max',      'openrouter', 'or-qwen3.6-max',      'frontier', ARRAY['chat','tools','vision','thinking'], 262144,  1.04, 6.24, 8192, 'medium', 'or-claude-sonnet', true),
  ('or-qwen3.6-plus',     'openrouter', 'or-qwen3.6-plus',     'balanced', ARRAY['chat','tools'],                     1000000, 0.33, 1.95, 8192, 'medium', 'or-claude-haiku',  true),
  ('or-qwen3.6-flash',    'openrouter', 'or-qwen3.6-flash',    'fast',     ARRAY['chat','tools'],                     1000000, 0.25, 1.50, 8192, 'fast',   'or-claude-haiku',  true),
  ('or-deepseek-v4-pro',  'openrouter', 'or-deepseek-v4-pro',  'frontier', ARRAY['chat','tools','reasoning'],         1048576, 0.43, 0.87, 8192, 'medium', 'or-deepseek-chat', true),
  ('or-deepseek-v4-flash','openrouter', 'or-deepseek-v4-flash','fast',     ARRAY['chat','tools'],                     1048576, 0.14, 0.28, 8192, 'fast',   'or-deepseek-chat', true),
  ('or-kimi-k2.6',        'openrouter', 'or-kimi-k2.6',        'balanced', ARRAY['chat','tools'],                     256000,  0.74, 4.66, 8192, 'medium', 'or-claude-haiku',  true),
  ('or-glm-5.1',          'openrouter', 'or-glm-5.1',          'balanced', ARRAY['chat','tools','vision'],            202752,  1.05, 3.50, 8192, 'medium', 'or-claude-sonnet', true),
  ('or-mimo-v2.5-pro',    'openrouter', 'or-mimo-v2.5-pro',    'frontier', ARRAY['chat','tools','reasoning'],         1048576, 1.00, 3.00, 8192, 'medium', 'or-claude-sonnet', true),
  ('or-ling-2.6-flash',   'openrouter', 'or-ling-2.6-flash',   'fast',     ARRAY['chat','tools'],                     262144,  0.08, 0.24, 8192, 'fast',   'or-claude-haiku',  true)
ON CONFLICT (name) DO UPDATE SET
  provider                = EXCLUDED.provider,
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
