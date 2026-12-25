-- SandCastles Migration 047: OpenRouter as universal fallback target.
--
-- The router/llm.ts retryable-status path walks the `fallback` column
-- on HTTP 429 (rate limit) / 5xx. Today most direct-API rows fall back
-- to a same-provider sibling (claude-sonnet → claude-sonnet-4-6, etc.),
-- which means a provider-wide outage exhausts the chain quickly.
--
-- This migration appends an OpenRouter mirror to the END of each
-- chain so a provider rate limit or outage transparently rolls over
-- to OpenRouter's hosted version of the same model. When direct API
-- credits are healthy, OpenRouter is never hit; when they aren't,
-- the user's request still completes against an OpenRouter provider
-- without any operator intervention.
--
-- Pattern: every direct-API row's existing in-provider fallback is
-- preserved. Only the LEAF of each chain is updated to point at the
-- OR mirror. The in-provider fallback row's column is what changes,
-- not the top-of-chain row, so the first-hop behavior is unchanged.

-- Anthropic chain leaves:
--   claude-haiku-4-5 (current leaf) → or-claude-haiku
--   claude-sonnet-4-6 (current leaf below sonnet/opus) → or-claude-sonnet
--   claude-opus-4-7 (current leaf above opus) → or-claude-opus
UPDATE model_registry SET fallback = 'or-claude-haiku',  updated_at = NOW() WHERE name = 'claude-haiku-4-5'   AND fallback IS NULL;
UPDATE model_registry SET fallback = 'or-claude-sonnet', updated_at = NOW() WHERE name = 'claude-sonnet-4-6'  AND (fallback IS NULL OR fallback NOT IN (SELECT name FROM model_registry WHERE provider='openrouter'));
UPDATE model_registry SET fallback = 'or-claude-opus',   updated_at = NOW() WHERE name = 'claude-opus-4-7'    AND fallback IS NULL;

-- OpenAI chain leaves:
UPDATE model_registry SET fallback = 'or-gpt-5-mini', updated_at = NOW() WHERE name = 'gpt-5-mini'           AND fallback IS NULL;
UPDATE model_registry SET fallback = 'or-gpt-5',      updated_at = NOW() WHERE name = 'gpt-5'                AND fallback IS NULL;

-- Google Gemini chain leaves:
--   gemini-2.5-flash (leaf) → or-gemini-flash
--   gemini-2.5-pro   (leaf) → or-gemini-pro
UPDATE model_registry SET fallback = 'or-gemini-flash', updated_at = NOW() WHERE name = 'gemini-2.5-flash'   AND fallback IS NULL;
UPDATE model_registry SET fallback = 'or-gemini-pro',   updated_at = NOW() WHERE name = 'gemini-2.5-pro'     AND fallback IS NULL;

-- DeepSeek chain leaves:
--   deepseek-chat already falls back to claude-haiku-4-5; that chain
--   now extends through Anthropic to or-claude-haiku via the leaf
--   update above. We add an OR-DeepSeek mirror for the V4 family so
--   reasoner / coder rows can land on a same-provider OR mirror.
UPDATE model_registry SET fallback = 'or-deepseek-chat', updated_at = NOW() WHERE name = 'deepseek-chat'      AND fallback = 'claude-haiku-4-5';
UPDATE model_registry SET fallback = 'or-deepseek-chat', updated_at = NOW() WHERE name = 'deepseek-coder'     AND fallback = 'claude-sonnet-4-6';
UPDATE model_registry SET fallback = 'or-claude-sonnet', updated_at = NOW() WHERE name = 'deepseek-reasoner'  AND fallback = 'claude-sonnet-4-6';
