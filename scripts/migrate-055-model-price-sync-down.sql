-- SandCastles Migration 055 - DOWN.
ALTER TABLE openrouter_catalog_snapshot DROP COLUMN IF EXISTS price_updates;
DROP TABLE IF EXISTS model_price_history;

UPDATE model_registry SET
  input_cost_per_million = 0,
  output_cost_per_million = 0,
  updated_at = NOW()
WHERE name = 'gemini-3-flash';
