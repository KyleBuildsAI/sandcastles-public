DROP INDEX IF EXISTS idx_workflow_runs_parent;

ALTER TABLE workflow_runs
  DROP COLUMN IF EXISTS parent_run_id;
