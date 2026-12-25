-- Reverse migration 072. Note: drops the new columns and restores the
-- original artifact_type / renderer_type / status / body constraints
-- from migration 071. Will fail if any artifact rows depend on the
-- new types (document/spreadsheet/meeting_recording/etc) - caller must
-- delete or convert them first.

ALTER TABLE artifacts
  DROP CONSTRAINT IF EXISTS artifacts_artifact_type_check,
  DROP CONSTRAINT IF EXISTS artifacts_renderer_type_check,
  DROP CONSTRAINT IF EXISTS artifacts_status_check,
  DROP CONSTRAINT IF EXISTS artifacts_auto_open_check,
  DROP CONSTRAINT IF EXISTS artifacts_created_by_check,
  DROP CONSTRAINT IF EXISTS artifacts_body_check;

DROP INDEX IF EXISTS idx_artifacts_parent_folder;
DROP INDEX IF EXISTS idx_artifacts_project_saved;

ALTER TABLE artifacts
  DROP COLUMN IF EXISTS structured_data,
  DROP COLUMN IF EXISTS file_extension,
  DROP COLUMN IF EXISTS export_paths,
  DROP COLUMN IF EXISTS parent_folder_id,
  DROP COLUMN IF EXISTS is_saved_to_chat,
  DROP COLUMN IF EXISTS is_saved_to_project,
  DROP COLUMN IF EXISTS autosave_enabled,
  DROP COLUMN IF EXISTS last_saved_at;

ALTER TABLE artifacts
  ADD CONSTRAINT artifacts_check  CHECK (artifact_type IN ('html','react','markdown','svg','mermaid','json','text','code','image','pdf','diagram','app_preview','external_url','unknown')),
  ADD CONSTRAINT artifacts_check1 CHECK (renderer_type IN ('iframe','markdown','svg','mermaid','code','image','pdf','external','none')),
  ADD CONSTRAINT artifacts_check2 CHECK (status IN ('ready','error','pending','superseded')),
  ADD CONSTRAINT artifacts_check3 CHECK (auto_open_preference IN ('auto','button','none')),
  ADD CONSTRAINT artifacts_check4 CHECK (created_by IN ('agent','user','system')),
  ADD CONSTRAINT artifacts_check5 CHECK ((file_path IS NOT NULL AND content IS NULL) OR (file_path IS NULL AND content IS NOT NULL));
