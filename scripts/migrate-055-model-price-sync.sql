-- SandCastles Migration 055: model price sync (v1.5.3).
--
--   1. Backfill the one direct-API row stuck at $0/$0 that
--      shouldn't be (gemini-3-flash). The placeholder mirrors the
--      gemini-2.5-flash list price; the biweekly OpenRouter
--      catalog refresher will overwrite it with the exact current
--      number on the next run.
--
--   2. Create model_price_history - append-only audit log written
--      by the refresher whenever an upstream catalog price differs
--      from what we have stored. Lets the dashboard surface
--      "price dropped to $X on May 4" and lets the operator
--      reconstruct what changed when when reviewing cost spikes.
--
--   3. Extend openrouter_catalog_snapshot with a price_updates
--      counter so the dashboard's "last refreshed" line can show
--      "synced N price changes" without a second query.
--
-- The 12 or-free-* rows at $0/$0 are intentionally untouched -
-- those models are genuinely free on OpenRouter and the dashboard
-- already renders a "Free" badge for them.

UPDATE model_registry SET
  input_cost_per_million = 0.30,
  output_cost_per_million = 2.50,
  updated_at = NOW()
WHERE name = 'gemini-3-flash'
  AND input_cost_per_million = 0
  AND output_cost_per_million = 0;

CREATE TABLE IF NOT EXISTS model_price_history (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  model_name    TEXT NOT NULL,
  source        TEXT NOT NULL,
  prev_input    NUMERIC(10,4),
  prev_output   NUMERIC(10,4),
  new_input     NUMERIC(10,4) NOT NULL,
  new_output    NUMERIC(10,4) NOT NULL,
  upstream_id   TEXT,
  changed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_model_price_history_model_name
  ON model_price_history(model_name, changed_at DESC);

ALTER TABLE openrouter_catalog_snapshot
  ADD COLUMN IF NOT EXISTS price_updates INT NOT NULL DEFAULT 0;
