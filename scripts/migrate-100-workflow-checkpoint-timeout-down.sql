DROP INDEX IF EXISTS idx_wrc_timeout;

ALTER TABLE workflow_run_checkpoints
  DROP COLUMN IF EXISTS timeout_at;
