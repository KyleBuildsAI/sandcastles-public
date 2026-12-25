-- Rollback for migration 066.
DROP INDEX IF EXISTS idx_mhc_risk;
ALTER TABLE meta_harness_changes DROP COLUMN IF EXISTS risk_level;
