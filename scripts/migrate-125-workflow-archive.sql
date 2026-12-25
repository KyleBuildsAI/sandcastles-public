-- 125: archive unused workflows. Archived workflows are hidden from the
-- default workflow list but kept (reversible). Defaults to not-archived.
-- Mirrors migrate-115-conversation-archive.
ALTER TABLE workflows
  ADD COLUMN IF NOT EXISTS archived boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

-- Partial index for the "archived" view (only the small archived set).
CREATE INDEX IF NOT EXISTS workflows_archived_idx
  ON workflows (archived_at DESC) WHERE archived = true;
