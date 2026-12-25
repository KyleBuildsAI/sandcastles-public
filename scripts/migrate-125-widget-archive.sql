-- SandCastles Migration 125: Widget archive.
-- archived_at marks a widget the user has shelved: hidden from the default
-- Widgets grid but fully preserved and one-click restorable. This is distinct
-- from the soft-delete performed via enabled=false (DELETE /v1/widgets), which
-- also unregisters the widget's invocation tool. Archive is pure visibility:
--   archived_at IS NULL      -> active (shows in the grid)
--   archived_at IS NOT NULL  -> archived (timestamp of when it was shelved)
-- An archived widget keeps enabled/tool state as-is, so unarchiving restores it
-- exactly.
ALTER TABLE widgets ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

-- The default list filters archived_at IS NULL and the Archived view filters
-- IS NOT NULL; a plain btree over the (mostly-NULL) column serves both.
CREATE INDEX IF NOT EXISTS idx_widgets_archived_at ON widgets(archived_at);
