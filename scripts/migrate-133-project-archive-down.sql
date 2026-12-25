-- Down for 133: drop the project archive flag.
DROP INDEX IF EXISTS idx_projects_archived;
ALTER TABLE projects DROP COLUMN IF EXISTS archived;
