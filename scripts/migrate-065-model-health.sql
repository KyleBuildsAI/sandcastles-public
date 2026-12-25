-- SandCastles Migration 065: per-model connection health tracking.
--
-- Pre-fix: registry rows like or-x-ai-grok-4-3 (auto-discovered by the
-- twice-weekly OpenRouter catalog refresh) had NO matching model_name
-- entry in config/litellm/config.yaml. LiteLLM rejected the call with
--   "Invalid model name passed in model=or-x-ai-grok-4-3"
-- and the run died at the first step. The dashboard had no way to
-- distinguish "broken" from "untested" - every model showed the same
-- enabled toggle regardless of whether it actually worked.
--
-- This migration adds a per-row health record so:
--   * The Models page can render Working / Failed / Not tested badges
--   * Chat / Agents / Wizard / Workflows pickers can hide failed models
--   * The pre-run validation guard can reject known-broken model names
--     with a friendly "model X is not available" before the run starts
--
-- Columns are nullable / defaulted so existing rows stay untouched until
-- the operator runs "Test all enabled models" from the UI.

ALTER TABLE model_registry
  ADD COLUMN IF NOT EXISTS health_status TEXT
    CHECK (health_status IS NULL OR health_status IN ('working', 'failed', 'skipped', 'unknown'));

ALTER TABLE model_registry
  ADD COLUMN IF NOT EXISTS health_error_category TEXT
    CHECK (health_error_category IS NULL OR health_error_category IN (
      'invalid_model_name',
      'missing_api_key',
      'authentication_failed',
      'provider_unreachable',
      'rate_limited',
      'unsupported_parameter',
      'quota_or_billing_error',
      'timeout',
      'bad_litellm_mapping',
      'unknown_error'
    ));

ALTER TABLE model_registry
  ADD COLUMN IF NOT EXISTS health_error_message TEXT;

ALTER TABLE model_registry
  ADD COLUMN IF NOT EXISTS health_latency_ms INTEGER;

ALTER TABLE model_registry
  ADD COLUMN IF NOT EXISTS health_tested_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_model_registry_health
  ON model_registry(health_status)
  WHERE health_status IS NOT NULL;

COMMENT ON COLUMN model_registry.health_status IS
  'Result of the most recent "hi" connection test. NULL = never tested.';
COMMENT ON COLUMN model_registry.health_error_category IS
  'Categorized failure reason; matches the categorizeError() taxonomy in lib/model-health.ts.';
COMMENT ON COLUMN model_registry.health_latency_ms IS
  'Round-trip latency of the test request, if it returned a response.';
COMMENT ON COLUMN model_registry.health_tested_at IS
  'Timestamp of the most recent health check (success or failure).';
