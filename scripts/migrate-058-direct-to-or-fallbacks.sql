-- SandCastles Migration 058: same-version OpenRouter fallback for
-- every direct-API row.
--
-- Rule: when a direct-API call returns a retryable failure (HTTP
-- 429, 5xx, network timeout - handled in lib/router.ts), the next
-- hop should be the SAME VERSION from OpenRouter. That way a
-- provider-side outage on Anthropic / OpenAI / Google / DeepSeek
-- transparently rolls over to OR's hosted copy of the same model
-- instead of degrading to a cheaper sibling first.
--
-- The previous chain pattern (claude-sonnet-4-7 → claude-sonnet-4-6
-- → or-claude-sonnet) optimized cost - try the cheaper sibling
-- before paying OR's premium. The new pattern optimizes recovery
-- speed and same-version semantic equivalence: if Anthropic 4-7 is
-- down, the OR mirror of 4-7 is closer to what the caller wanted
-- than 4-6 ever was.
--
-- The OR mirror's own fallback chain is preserved (it's the
-- responsibility of migration 046 + future ones to set those), so
-- if OR is ALSO down the request degrades through OR's siblings
-- before failing.
--
-- Alias rows (name != litellm_model) keep their existing fallback
-- - those just resolve to a versioned leaf, which then has its
-- own OR fallback set here.

-- ── Anthropic ────────────────────────────────────────────────────────────
UPDATE model_registry SET fallback = 'or-claude-opus',    updated_at = NOW() WHERE name = 'claude-opus-4-7';
UPDATE model_registry SET fallback = 'or-claude-opus',    updated_at = NOW() WHERE name = 'claude-opus-4-6';
UPDATE model_registry SET fallback = 'or-claude-sonnet',  updated_at = NOW() WHERE name = 'claude-sonnet-4-7';
UPDATE model_registry SET fallback = 'or-claude-sonnet',  updated_at = NOW() WHERE name = 'claude-sonnet-4-6';
UPDATE model_registry SET fallback = 'or-claude-haiku',   updated_at = NOW() WHERE name = 'claude-haiku-4-7';
UPDATE model_registry SET fallback = 'or-claude-haiku',   updated_at = NOW() WHERE name = 'claude-haiku-4-5';

-- ── OpenAI (no per-version OR mirror seeded; fall to closest tier) ──────
UPDATE model_registry SET fallback = 'or-gpt-5',          updated_at = NOW() WHERE name = 'gpt-5.5';
UPDATE model_registry SET fallback = 'or-gpt-5-mini',     updated_at = NOW() WHERE name = 'gpt-5.5-mini';
UPDATE model_registry SET fallback = 'or-gpt-5',          updated_at = NOW() WHERE name = 'gpt-5';
UPDATE model_registry SET fallback = 'or-gpt-5-mini',     updated_at = NOW() WHERE name = 'gpt-5-mini';
UPDATE model_registry SET fallback = 'or-gpt-5-mini',     updated_at = NOW() WHERE name = 'gpt-4o';
UPDATE model_registry SET fallback = 'or-gpt-5-mini',     updated_at = NOW() WHERE name = 'gpt-4o-mini';
UPDATE model_registry SET fallback = 'or-gpt-5',          updated_at = NOW() WHERE name = 'o3';
UPDATE model_registry SET fallback = 'or-gpt-5-mini',     updated_at = NOW() WHERE name = 'o4-mini';

-- ── Google Gemini ───────────────────────────────────────────────────────
UPDATE model_registry SET fallback = 'or-gemini-pro',     updated_at = NOW() WHERE name = 'gemini-3.1-pro';
UPDATE model_registry SET fallback = 'or-gemini-flash',   updated_at = NOW() WHERE name = 'gemini-3.1-flash';
UPDATE model_registry SET fallback = 'or-gemini-pro',     updated_at = NOW() WHERE name = 'gemini-3-pro';
UPDATE model_registry SET fallback = 'or-gemini-flash',   updated_at = NOW() WHERE name = 'gemini-3-flash';
UPDATE model_registry SET fallback = 'or-gemini-pro',     updated_at = NOW() WHERE name = 'gemini-2.5-pro';
UPDATE model_registry SET fallback = 'or-gemini-flash',   updated_at = NOW() WHERE name = 'gemini-2.5-flash';

-- ── DeepSeek ────────────────────────────────────────────────────────────
UPDATE model_registry SET fallback = 'or-deepseek-v4-pro', updated_at = NOW() WHERE name = 'deepseek-v4';
UPDATE model_registry SET fallback = 'or-deepseek-v4-pro', updated_at = NOW() WHERE name = 'deepseek-reasoner';
UPDATE model_registry SET fallback = 'or-deepseek-chat',   updated_at = NOW() WHERE name = 'deepseek-chat';
UPDATE model_registry SET fallback = 'or-deepseek-chat',   updated_at = NOW() WHERE name = 'deepseek-coder';
