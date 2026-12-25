-- Down: Phase 3a widget revisions.
ALTER TABLE widgets DROP COLUMN IF EXISTS version;
ALTER TABLE widget_candidates DROP COLUMN IF EXISTS kind;
ALTER TABLE widget_candidates DROP COLUMN IF EXISTS parent_widget_id;
