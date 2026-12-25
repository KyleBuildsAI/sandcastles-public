-- Rollback for Migration 119: drop the executable-action columns.
-- The duplicate-dismissal backfill is not reversed (rows keep status
-- 'dismissed'; use the reset endpoint to re-open any individually).
ALTER TABLE meta_harness_changes
  DROP COLUMN IF EXISTS action,
  DROP COLUMN IF EXISTS executed_at,
  DROP COLUMN IF EXISTS execution_result;
