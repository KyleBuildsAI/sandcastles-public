-- Down migration for 125: remove the widget archive column + index.
DROP INDEX IF EXISTS idx_widgets_archived_at;
ALTER TABLE widgets DROP COLUMN IF EXISTS archived_at;
