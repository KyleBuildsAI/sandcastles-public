-- Files + message attachments.
--
-- File-Library-ready data model: every uploaded file is one row in
-- `files`, scoped to one of {chat, project, library}. The same row
-- can be linked into a chat message via `message_attachments`. When
-- a file's scope flips from chat → project, no re-upload happens -
-- we just update scope + project_id and the existing storage_path
-- stays valid.
--
-- Storage layout (host-side, bind-mounted into the API container):
--   /workspace/files/<yyyy>/<mm>/<file_id>__<sanitized-original>
-- The path is stored relative to /workspace so the row stays valid
-- if the mount point ever moves.

CREATE TABLE IF NOT EXISTS files (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id          UUID REFERENCES conversations(id) ON DELETE SET NULL,
  project_id               UUID REFERENCES projects(id) ON DELETE SET NULL,
  -- Display vs storage names. original_filename keeps the user's
  -- name (with safe sanitization); stored_filename is the on-disk
  -- name (id-prefixed, no traversal).
  original_filename        TEXT NOT NULL,
  stored_filename          TEXT NOT NULL,
  mime_type                TEXT NOT NULL,
  file_extension           TEXT,
  size_bytes               BIGINT NOT NULL DEFAULT 0,
  storage_path             TEXT NOT NULL,           -- relative to /workspace
  -- Scope
  scope                    TEXT NOT NULL DEFAULT 'chat',
  -- Pipeline state
  status                   TEXT NOT NULL DEFAULT 'uploaded',
  -- Optional extracted text for AI context. We don't dump huge files
  -- inline - the path lets us stream them through chunkers later.
  extracted_text_path      TEXT,
  extracted_text_preview   TEXT,
  -- Free-form per-type metadata (page count, sheet names, dims, etc.)
  metadata                 JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Audit
  created_by               TEXT NOT NULL DEFAULT 'user',
  error_message            TEXT,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (scope IN ('chat','project','library')),
  CHECK (status IN ('pending','uploading','uploaded','processing','ready','failed','deleted')),
  CHECK (created_by IN ('user','agent','system'))
);
CREATE INDEX IF NOT EXISTS idx_files_conversation ON files(conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_files_project      ON files(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_files_status       ON files(status);

-- Join: a message can have N attached files; a file can be referenced
-- by N messages (e.g. project file reused across chats).
CREATE TABLE IF NOT EXISTS message_attachments (
  message_id   UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  file_id      UUID NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  position     INT  NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (message_id, file_id)
);
CREATE INDEX IF NOT EXISTS idx_message_attachments_file ON message_attachments(file_id);
