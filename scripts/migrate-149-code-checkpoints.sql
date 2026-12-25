-- 149: Code checkpoints (Claude Code style). Before the Code agent writes a
-- file, the file's previous state is saved as a checkpoint row (an undo log,
-- not a directory snapshot - command side-effects like npm install are
-- intentionally outside its scope, matching Claude Code's own semantics).
-- Rewinding to a checkpoint restores every captured change made at or after
-- it, newest first, then consumes those rows.
CREATE TABLE IF NOT EXISTS code_checkpoints (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id   UUID NOT NULL REFERENCES code_sessions(id) ON DELETE CASCADE,
  file_path    TEXT NOT NULL,             -- relative to the session workspace
  prev_content TEXT,                      -- NULL = the file did not exist yet
  label        TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_code_checkpoints_session ON code_checkpoints(session_id, created_at DESC);
