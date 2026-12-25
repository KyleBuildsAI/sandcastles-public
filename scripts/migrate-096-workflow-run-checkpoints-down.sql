ALTER TABLE workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_status_check;
ALTER TABLE workflow_runs
  ADD CONSTRAINT workflow_runs_status_check
  CHECK (status IN ('running','succeeded','failed','cancelled'));

DROP INDEX IF EXISTS idx_wrc_status;
DROP INDEX IF EXISTS idx_wrc_run_id;
DROP TABLE IF EXISTS workflow_run_checkpoints;
