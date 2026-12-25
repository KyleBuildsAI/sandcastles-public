-- Rollback for migration 065. Drops the per-model health columns and
-- their index. Idempotent.

DROP INDEX IF EXISTS idx_model_registry_health;

ALTER TABLE model_registry DROP COLUMN IF EXISTS health_tested_at;
ALTER TABLE model_registry DROP COLUMN IF EXISTS health_latency_ms;
ALTER TABLE model_registry DROP COLUMN IF EXISTS health_error_message;
ALTER TABLE model_registry DROP COLUMN IF EXISTS health_error_category;
ALTER TABLE model_registry DROP COLUMN IF EXISTS health_status;
