-- 093: Context-health calibration runs.
--
-- A "memory probe" benchmark that measures whether a model can still
-- recall a sentinel token after we fill its context to a target size.
-- Each run tests two fill levels (low + high) with K trials each;
-- accuracy is the fraction of trials where the model returned the
-- sentinel verbatim. The output is raw measurement data - we do NOT
-- auto-derive threshold overrides from it in v1. Users review the
-- numbers and set per-model overrides manually via the Models page.
--
-- Cost is real. A single run at 64K input tokens on a frontier model
-- is on the order of $1; the route refuses to start without a
-- spending estimate the caller has acknowledged.

CREATE TABLE IF NOT EXISTS context_health_calibration_runs (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  model_name            TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'running', 'complete', 'error')),
  test_size_tokens_low  INTEGER NOT NULL,
  test_size_tokens_high INTEGER NOT NULL,
  trials_per_size       INTEGER NOT NULL,
  accuracy_low          NUMERIC(4,3),
  accuracy_high         NUMERIC(4,3),
  cost_estimate_usd     NUMERIC(8,4),
  cost_actual_usd       NUMERIC(8,4),
  error_message         TEXT,
  raw_results           JSONB,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at          TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_chc_model ON context_health_calibration_runs(model_name);
CREATE INDEX IF NOT EXISTS idx_chc_created ON context_health_calibration_runs(created_at DESC);
