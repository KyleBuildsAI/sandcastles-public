-- Add starred + starred_at to conversations so the chat sidebar can
-- pin starred chats above folders + the unfiled section. starred_at
-- holds the moment the user starred (or last re-starred) the chat;
-- the sidebar sorts the Starred section by it descending so the most
-- recently starred chat sits at the very top.
--
-- The partial index keeps the index small (only starred rows are
-- ever read by it) - the sidebar query is "starred=true ORDER BY
-- starred_at DESC LIMIT N", which this index serves directly.

ALTER TABLE conversations
  ADD COLUMN starred BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN starred_at TIMESTAMPTZ;

CREATE INDEX idx_conversations_starred
  ON conversations(starred_at DESC)
  WHERE starred = true;
