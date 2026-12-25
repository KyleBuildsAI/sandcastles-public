-- migrate-130-assistant-favorite: the star now means "favorite" (any number of
-- assistants), and favorites sort to the top of the list + the chat picker.
ALTER TABLE assistants ADD COLUMN IF NOT EXISTS favorite BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_assistants_favorite ON assistants(favorite) WHERE favorite = true;
