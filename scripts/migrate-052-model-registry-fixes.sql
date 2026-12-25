-- SandCastles Migration 052: model_registry data fixes (v1.5.0).
--
-- Six fixes to Anthropic-family rows that drifted across migrations
-- 030/031/044/047:
--
--   1. claude-sonnet (alias) - fallback was self-referential
--      (claude-sonnet → claude-sonnet). Now points at the latest
--      versioned leaf (claude-sonnet-4-6).
--
--   2. claude-haiku (alias) - input/output cost rows were stale
--      Claude-3.5-Haiku pricing ($0.80 / $4.00). LiteLLM aliases the
--      name to claude-haiku-4-5, which is priced at $1.00 / $5.00 -
--      the registry now matches the gateway.
--
--   3. claude-haiku (alias) - fallback was NULL. Migration 047
--      extended claude-haiku-4-5 to or-claude-haiku but missed the
--      alias row, so requests hitting `claude-haiku` directly never
--      benefited from the OR fallback. Wired through.
--
--   4. claude-opus-4-7 - fallback was claude-opus-4-6. Migration 047
--      intended to make this leaf fall to or-claude-opus, but the
--      `WHERE fallback IS NULL` guard skipped the row because it
--      already had an in-Anthropic fallback. Replaced with a chain
--      that reaches OR via the Opus mirror, not via Sonnet.
--
--   5. claude-opus (alias) - fallback was claude-opus-4-6, skipping
--      the newer claude-opus-4-7 leaf. Reordered so the alias falls
--      to the latest leaf first.
--
--   6. claude-opus-4-6 - fallback chain re-pointed at
--      or-claude-opus rather than claude-sonnet-4-6 so the Opus
--      family chain stays in-tier for as long as possible before
--      degrading to Sonnet/OR-Sonnet.

UPDATE model_registry SET fallback = 'claude-sonnet-4-6', updated_at = NOW() WHERE name = 'claude-sonnet';

UPDATE model_registry SET
  input_cost_per_million  = 1.00,
  output_cost_per_million = 5.00,
  fallback                = 'or-claude-haiku',
  updated_at              = NOW()
WHERE name = 'claude-haiku';

UPDATE model_registry SET fallback = 'or-claude-opus',  updated_at = NOW() WHERE name = 'claude-opus-4-7';
UPDATE model_registry SET fallback = 'claude-opus-4-7', updated_at = NOW() WHERE name = 'claude-opus';
UPDATE model_registry SET fallback = 'or-claude-opus',  updated_at = NOW() WHERE name = 'claude-opus-4-6';
