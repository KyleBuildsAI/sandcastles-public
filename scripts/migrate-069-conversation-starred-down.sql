DROP INDEX IF EXISTS idx_conversations_starred;

ALTER TABLE conversations
  DROP COLUMN IF EXISTS starred_at,
  DROP COLUMN IF EXISTS starred;
