-- SandCastles Migration 030: Update model registry with latest Claude 4.7 and GPT-5.5
-- Adds new models and points aliases at the latest production releases.

INSERT INTO model_registry (name, provider, litellm_model, tier, capabilities, context_window, input_cost_per_million, output_cost_per_million, max_tokens, latency_tier, fallback, enabled)
VALUES
  -- Claude 4.7 (latest)
  ('claude-opus-4-7',    'anthropic', 'claude-opus-4-7',    'frontier', ARRAY['chat','tools','vision','thinking'], 1000000, 15.00, 75.00, 8192, 'medium', 'claude-opus-4-6', true),
  ('claude-sonnet-4-7',  'anthropic', 'claude-sonnet-4-7',  'balanced', ARRAY['chat','tools','vision','thinking'], 1000000, 3.00,  15.00, 8192, 'medium', 'claude-sonnet-4-6', true),
  ('claude-haiku-4-7',   'anthropic', 'claude-haiku-4-7',   'fast',     ARRAY['chat','tools','vision'],            200000,  1.00,  5.00,  8192, 'fast',   'claude-haiku-4-5', true),
  -- Claude 4.5 Haiku (current production fast tier)
  ('claude-haiku-4-5',   'anthropic', 'claude-haiku-4-5',   'fast',     ARRAY['chat','tools','vision'],            200000,  1.00,  5.00,  8192, 'fast',   'claude-haiku', true),
  -- OpenAI GPT-5.5 series
  ('gpt-5.5',            'openai',    'gpt-5.5',            'frontier', ARRAY['chat','tools','vision'],            400000,  10.00, 30.00, 8192, 'medium', 'gpt-5', true),
  ('gpt-5.5-mini',       'openai',    'gpt-5.5-mini',       'balanced', ARRAY['chat','tools','vision'],            400000,  2.00,  8.00,  8192, 'fast',   'gpt-5-mini', true),
  ('gpt-5',              'openai',    'gpt-5',              'frontier', ARRAY['chat','tools','vision'],            400000,  8.00,  24.00, 8192, 'medium', 'gpt-4o', true),
  ('gpt-5-mini',         'openai',    'gpt-5-mini',         'balanced', ARRAY['chat','tools','vision'],            400000,  1.50,  6.00,  8192, 'fast',   'gpt-4o-mini', true),
  ('gpt-4o',             'openai',    'gpt-4o',             'balanced', ARRAY['chat','tools','vision'],            128000,  2.50,  10.00, 8192, 'fast',   'gpt-4o-mini', true),
  ('gpt-4o-mini',        'openai',    'gpt-4o-mini',        'fast',     ARRAY['chat','tools','vision'],            128000,  0.15,  0.60,  8192, 'fast',   NULL, true),
  ('o3',                 'openai',    'o3',                 'frontier', ARRAY['chat','reasoning'],                  200000,  15.00, 60.00, 100000,'slow',  'o4-mini', true),
  ('o4-mini',            'openai',    'o4-mini',            'balanced', ARRAY['chat','reasoning'],                  200000,  3.00,  12.00, 65000, 'medium','gpt-4o-mini', true),
  -- Google Gemini
  ('gemini-2.5-pro',     'google',    'gemini-2.5-pro',     'frontier', ARRAY['chat','tools','vision'],            2000000, 1.25,  10.00, 8192, 'medium', 'gemini-2.5-flash', true),
  ('gemini-2.5-flash',   'google',    'gemini-2.5-flash',   'fast',     ARRAY['chat','tools','vision'],            1000000, 0.30,  2.50,  8192, 'fast',   NULL, true)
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

-- Update aliases to point at latest production models
UPDATE model_registry SET litellm_model = 'claude-opus-4-7',  fallback = 'claude-opus-4-6', updated_at = NOW() WHERE name = 'claude-opus';
UPDATE model_registry SET litellm_model = 'claude-sonnet-4-6', fallback = 'claude-sonnet',  updated_at = NOW() WHERE name = 'claude-sonnet';
UPDATE model_registry SET litellm_model = 'claude-haiku-4-5',  fallback = NULL,             updated_at = NOW() WHERE name = 'claude-haiku';
