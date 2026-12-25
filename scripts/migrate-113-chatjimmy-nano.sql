-- SandCastles Migration 113: ChatJimmy nano speed tier (experimental / disposable)
--
-- Registers chatjimmy-nano (Taalas HC1 / Llama 3.1 8B) as a keyless, fast,
-- cloud-tier model served by the local jimmy-proxy (Fadeleke57/jimmy-proxy) at
-- http://172.18.0.1:4100/v1, which fronts the chatjimmy.ai open-beta demo. The
-- matching LiteLLM entry is added in config/litellm/config.yaml in the same
-- change (model-config-sync marks ghost registry rows failed, so both sides
-- must land together).
--
-- Properties (see docs/experimental/chatjimmy-nano.md):
--   * privacy_tier = 'cloud' (MANDATORY): it is a public demo, never local;
--     it must never serve privacy-required traffic or contaminate local memory.
--   * requires_workstation = false.
--   * capabilities = {chat} ONLY. Tool calling is XML-emulated and unreliable,
--     so NO 'tools' or 'vision' -- the router will never pick it for tool- or
--     vision-gated tasks (the capabilities_required check excludes it).
--   * context_window = 6000: the proxy silently returns an empty HTTP 200 once
--     the prefill exceeds ~6k tokens, so the input is hard-capped upstream.
--   * pricing = 0 (free open-beta demo).
--   * fallback = claude-haiku: the enabled, reliable fast-tier model used when
--     nano is oversized or unavailable (gemini-2.5-flash is disabled).
--   * tier = 'fast', latency_tier = 'fast'.
--
-- Three routing_rules (priority 40, AFTER local-first at 20-30 so they never
-- preempt the workstation, BEFORE short-input-fast at 50) send only the short,
-- no-tool fast-tier contexts to nano, each gated on a 4500-token input cap
-- (well under the 6k hard limit; an oversized request falls through to the
-- normal fast tier). Under privacy='required', findModel() filters nano (cloud)
-- out, so these rules can never route private traffic to it.

INSERT INTO model_registry
  (name, provider, litellm_model, tier, capabilities, context_window, input_cost_per_million, output_cost_per_million, max_tokens, latency_tier, fallback, enabled, requires_workstation, privacy_tier)
VALUES
  ('chatjimmy-nano', 'chatjimmy', 'chatjimmy-nano', 'fast', ARRAY['chat'], 6000, 0, 0, 2048, 'fast', 'claude-haiku', true, false, 'cloud')
ON CONFLICT (name) DO UPDATE SET
  provider = EXCLUDED.provider,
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
  requires_workstation = EXCLUDED.requires_workstation,
  privacy_tier = EXCLUDED.privacy_tier,
  updated_at = NOW();

INSERT INTO routing_rules (name, description, priority, condition, action) VALUES
  ('nano-summarization',
   'Send short conversation summarization to the chatjimmy-nano speed tier (experimental). Gated under 4500 input tokens; larger inputs fall through to the normal fast tier.',
   40,
   '{"context": "summarization", "max_input_tokens": 4500}',
   '{"model": "chatjimmy-nano", "reason": "short summarization: nano speed tier", "unavailable_fallback": "claude-haiku"}'),
  ('nano-clarification',
   'Send quick clarification / prompt-rewrite turns to the chatjimmy-nano speed tier (experimental). Gated under 4500 input tokens.',
   40,
   '{"context": "clarification", "max_input_tokens": 4500}',
   '{"model": "chatjimmy-nano", "reason": "quick clarification / prompt-rewrite: nano speed tier", "unavailable_fallback": "claude-haiku"}'),
  ('nano-pattern-description',
   'Send quick classification / pattern-description to the chatjimmy-nano speed tier (experimental). Gated under 4500 input tokens.',
   40,
   '{"context": "pattern-description", "max_input_tokens": 4500}',
   '{"model": "chatjimmy-nano", "reason": "quick classification: nano speed tier", "unavailable_fallback": "claude-haiku"}')
ON CONFLICT (name) DO NOTHING;
