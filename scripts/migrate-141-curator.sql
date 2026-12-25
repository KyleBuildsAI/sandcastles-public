-- Curator: watches chat conversations, understands their topic, and files
-- unfiled ones into the best-fit project folder (auto or as suggestions).
--
-- Folders == projects (conversations.project_id). "Filing" a conversation is
-- just setting its project_id; the Curator picks which folder.

-- Singleton config row (id is pinned to 1).
CREATE TABLE IF NOT EXISTS curator_config (
  id                   INTEGER PRIMARY KEY DEFAULT 1,
  enabled              BOOLEAN NOT NULL DEFAULT false,      -- scheduled monitor on/off
  auto_apply           BOOLEAN NOT NULL DEFAULT false,      -- move automatically vs suggest-only
  confidence_threshold NUMERIC(3, 2) NOT NULL DEFAULT 0.75, -- min confidence to auto-move
  interval_hours       INTEGER NOT NULL DEFAULT 6,          -- how often the monitor scans
  last_scan_at         TIMESTAMPTZ,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT curator_config_singleton CHECK (id = 1)
);
INSERT INTO curator_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Every move the Curator makes (auto or user-approved), for the progress feed.
CREATE TABLE IF NOT EXISTS curator_log (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id    UUID REFERENCES conversations(id) ON DELETE CASCADE,
  conversation_title TEXT,
  from_project_id    UUID,
  to_project_id      UUID,
  to_project_name    TEXT,
  confidence         NUMERIC(3, 2),
  reason             TEXT,
  auto               BOOLEAN NOT NULL DEFAULT false,        -- auto-moved vs user-approved
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_curator_log_created ON curator_log(created_at DESC);
