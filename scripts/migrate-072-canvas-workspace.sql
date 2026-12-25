-- Canvas workspace expansion: documents, spreadsheets, meetings, exports.
--
-- Extends migration 071 (artifacts) with the columns needed for the
-- chat-integrated workspace: structured_data for grids, file_extension
-- for export naming, export_paths to remember per-format export
-- locations, parent_folder_id for project subfoldering, autosave
-- bookkeeping, and chat/project save flags. Loosens the (file_path
-- XOR content) constraint to allow both null on a freshly-created
-- workspace artifact (a blank document/spreadsheet starts with empty
-- structured_data and gets content/file_path filled in over time).

ALTER TABLE artifacts
  ADD COLUMN IF NOT EXISTS structured_data    JSONB,
  ADD COLUMN IF NOT EXISTS file_extension     TEXT,
  ADD COLUMN IF NOT EXISTS export_paths       JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS parent_folder_id   UUID,
  ADD COLUMN IF NOT EXISTS is_saved_to_chat   BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS is_saved_to_project BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS autosave_enabled   BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS last_saved_at      TIMESTAMPTZ;

ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_check;
ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_check1;
ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_check2;
ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_check3;
ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_check4;
ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_check5;
ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_artifact_type_check;
ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_renderer_type_check;
ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_status_check;
ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_auto_open_check;
ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_created_by_check;
ALTER TABLE artifacts DROP CONSTRAINT IF EXISTS artifacts_body_check;

ALTER TABLE artifacts
  ADD CONSTRAINT artifacts_artifact_type_check CHECK (artifact_type IN (
    'document','spreadsheet','meeting_recording','transcript','notes','data_table',
    'html','react','markdown','svg','mermaid','json','text','code','image','pdf',
    'diagram','app_preview','external_url','unknown'
  )),
  ADD CONSTRAINT artifacts_renderer_type_check CHECK (renderer_type IN (
    'document','spreadsheet','meeting',
    'iframe','markdown','svg','mermaid','code','image','pdf','external','none'
  )),
  ADD CONSTRAINT artifacts_status_check CHECK (status IN ('ready','error','pending','superseded','deleted')),
  ADD CONSTRAINT artifacts_auto_open_check CHECK (auto_open_preference IN ('auto','button','none')),
  ADD CONSTRAINT artifacts_created_by_check CHECK (created_by IN ('agent','user','system')),
  ADD CONSTRAINT artifacts_body_check CHECK (
    -- Either:
    --   (a) classic file/inline mutex (one set, the other null), OR
    --   (b) structured_data is the source of truth (sheets/meetings),
    --       in which case file_path and content may both be null.
    (file_path IS NOT NULL AND content IS NULL)
    OR (file_path IS NULL AND content IS NOT NULL)
    OR (structured_data IS NOT NULL)
    OR (file_path IS NULL AND content IS NULL AND structured_data IS NULL)
  );

CREATE INDEX IF NOT EXISTS idx_artifacts_parent_folder ON artifacts(parent_folder_id) WHERE parent_folder_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_artifacts_project_saved ON artifacts(project_id, is_saved_to_project) WHERE project_id IS NOT NULL;
