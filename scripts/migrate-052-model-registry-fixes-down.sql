-- SandCastles Migration 052 - DOWN.
-- Restores the pre-052 fallbacks and stale claude-haiku alias prices.

UPDATE model_registry SET fallback = 'claude-sonnet',     updated_at = NOW() WHERE name = 'claude-sonnet';
UPDATE model_registry SET
  input_cost_per_million  = 0.80,
  output_cost_per_million = 4.00,
  fallback                = NULL,
  updated_at              = NOW()
WHERE name = 'claude-haiku';
UPDATE model_registry SET fallback = 'claude-opus-4-6',    updated_at = NOW() WHERE name = 'claude-opus-4-7';
UPDATE model_registry SET fallback = 'claude-opus-4-6',    updated_at = NOW() WHERE name = 'claude-opus';
UPDATE model_registry SET fallback = 'claude-sonnet-4-6',  updated_at = NOW() WHERE name = 'claude-opus-4-6';
