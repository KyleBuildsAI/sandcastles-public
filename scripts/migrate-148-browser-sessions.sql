-- 148: Browser - the computer-use agent (ChatGPT Agent / OpenClaw Browser
-- Node style). Each session gets its own headless Chromium container; the
-- transcript records every navigation, click and screenshot so the whole
-- browsing session is reviewable.
CREATE TABLE IF NOT EXISTS browser_sessions (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title      TEXT NOT NULL DEFAULT 'New session',
  status     TEXT NOT NULL DEFAULT 'idle'
               CHECK (status IN ('idle', 'running', 'error')),
  messages   JSONB NOT NULL DEFAULT '[]'::jsonb,  -- [{role, content, tool?, detail?, shot?, at}]
  model      TEXT,
  error      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_browser_sessions_updated ON browser_sessions(updated_at DESC);
