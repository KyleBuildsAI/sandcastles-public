-- Memory boundary: conversations carry the scope of the surface they were
-- created on. 'shared' = other people can see replies (Discord channels,
-- Telegram groups); prompts skip personal memory and personal-data tools
-- refuse to run. Sticky: once shared, always shared.
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS context_scope text NOT NULL DEFAULT 'private';
