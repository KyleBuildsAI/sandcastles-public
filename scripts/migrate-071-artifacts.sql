-- Artifacts - chat-attached visual outputs (the "Canvas" data model).
--
-- An artifact is one of:
--   (a) a file-backed artifact: file_path is set, content is null,
--       served via /v1/artifacts/:id/serve from the project folder;
--   (b) an inline artifact: content is set (the literal text), no
--       file_path, served from the column directly.
--
-- conversation_id is the load-bearing FK - the right-side Canvas
-- panel is tied to a conversation, not a project. message_id is
-- nullable because some artifacts are created from agent runs
-- without a chat message anchor.

CREATE TABLE artifacts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id     UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id          UUID REFERENCES messages(id) ON DELETE SET NULL,
  project_id          UUID REFERENCES projects(id) ON DELETE SET NULL,
  -- Display
  title               TEXT NOT NULL,
  -- Source. One of file_path or content must be non-null.
  file_path           TEXT,
  content             TEXT,
  source_file_path    TEXT,
  -- Type / rendering
  artifact_type       TEXT NOT NULL,
  mime_type           TEXT,
  renderer_type       TEXT NOT NULL,
  is_previewable      BOOLEAN NOT NULL DEFAULT false,
  is_editable         BOOLEAN NOT NULL DEFAULT false,
  -- Trigger preference for the side panel: 'auto', 'button', 'none'
  auto_open_preference TEXT NOT NULL DEFAULT 'button',
  -- State
  status              TEXT NOT NULL DEFAULT 'ready',
  error_message       TEXT,
  -- Versioning (linear chain via parent_artifact_id)
  version             INT NOT NULL DEFAULT 1,
  parent_artifact_id  UUID REFERENCES artifacts(id) ON DELETE SET NULL,
  version_note        TEXT,
  -- Audit
  created_by          TEXT NOT NULL DEFAULT 'agent',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (artifact_type IN ('html','react','markdown','svg','mermaid','json','text','code','image','pdf','diagram','app_preview','external_url','unknown')),
  CHECK (renderer_type IN ('iframe','markdown','svg','mermaid','code','image','pdf','external','none')),
  CHECK (status IN ('ready','error','pending','superseded')),
  CHECK (auto_open_preference IN ('auto','button','none')),
  CHECK (created_by IN ('agent','user','system')),
  CHECK ((file_path IS NOT NULL AND content IS NULL) OR (file_path IS NULL AND content IS NOT NULL))
);
CREATE INDEX idx_artifacts_conversation ON artifacts(conversation_id, created_at DESC);
CREATE INDEX idx_artifacts_message ON artifacts(message_id) WHERE message_id IS NOT NULL;
CREATE INDEX idx_artifacts_parent ON artifacts(parent_artifact_id) WHERE parent_artifact_id IS NOT NULL;
