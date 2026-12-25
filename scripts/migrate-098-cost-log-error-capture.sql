-- 098: cost_log error capture for KAIROS detector 3 prep.
--
-- Today cost_log only carries SUCCESSFUL model calls. Failed calls
-- log a warning via logEvent → Loki but leave no row in postgres,
-- so detector 3's "error rate per model over rolling window" math
-- has no signal to read. This migration:
--
--   1. Adds a status column ('success' | 'error') with default
--      'success' so existing INSERTs pass through unchanged.
--   2. Adds error_class + error_message columns (nullable) to
--      capture failure detail.
--   3. Adds a composite (model_name, created_at DESC) index for
--      detector 3's grouped-rate query. Volume is ~14 rows/day
--      today so a partial index isn't needed - full index keeps
--      the predicate-free query plan simple.
--
-- Per-attempt rows: when chatCompletion's per-model fallback walks
-- modelsToTry [A, B, C] and A fails → B succeeds, the post-this-
-- migration behavior is TWO rows (A's error + B's success), one per
-- attempted model. The success row's existing fallback_from='A'
-- continues to indicate the originally-attempted model - both
-- interpretations coexist.
--
-- NOTE: post-this-migration, the failure of a "tried-first" model
-- is its own row with status='error'. The fallback_from column on
-- the eventually-successful row continues to indicate the
-- originally-attempted model. Both interpretations coexist; no
-- schema change required.

ALTER TABLE cost_log
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'success'
    CHECK (status IN ('success','error')),
  ADD COLUMN IF NOT EXISTS error_class TEXT,
  ADD COLUMN IF NOT EXISTS error_message TEXT;

CREATE INDEX IF NOT EXISTS idx_cost_log_model_created
  ON cost_log (model_name, created_at DESC);
