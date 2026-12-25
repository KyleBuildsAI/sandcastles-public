-- Revert migrate-130-assistant-favorite.
DROP INDEX IF EXISTS idx_assistants_favorite;
ALTER TABLE assistants DROP COLUMN IF EXISTS favorite;
