-- Rollback for 125: remove the workflow archive columns + index.
DROP INDEX IF EXISTS workflows_archived_idx;
ALTER TABLE workflows
  DROP COLUMN IF EXISTS archived,
  DROP COLUMN IF EXISTS archived_at;
