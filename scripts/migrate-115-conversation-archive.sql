-- 115: archive old chats. Archived conversations are hidden from the default
-- chat list but kept (reversible). Defaults to not-archived.
ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS archived boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

-- Partial index for the "archived" view (only the small archived set).
CREATE INDEX IF NOT EXISTS conversations_archived_idx
  ON conversations (archived_at DESC) WHERE archived = true;
