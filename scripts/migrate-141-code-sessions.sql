-- 141: Code - an embedded agentic coding assistant (Claude Code / Codex style).
-- Each session is a conversation bound to a folder in the shared /workspace
-- volume. messages holds the full transcript: user prompts, the agent's tool
-- steps (file reads/writes, commands run) and its replies, so every action is
-- reviewable in the UI.
CREATE TABLE IF NOT EXISTS code_sessions (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title      TEXT NOT NULL DEFAULT 'New session',
  workspace  TEXT NOT NULL,                        -- dir relative to /workspace
  status     TEXT NOT NULL DEFAULT 'idle'
               CHECK (status IN ('idle', 'running', 'error')),
  messages   JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{role, content, tool?, detail?, at}]
  model      TEXT,
  error      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_code_sessions_updated ON code_sessions(updated_at DESC);
