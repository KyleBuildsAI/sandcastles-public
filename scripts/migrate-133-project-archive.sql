-- 133: Projects - soft-archive flag. Archived projects are hidden from the
-- active list but keep all their data (and can be restored or deleted).
ALTER TABLE projects ADD COLUMN IF NOT EXISTS archived boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_projects_archived ON projects(archived);
