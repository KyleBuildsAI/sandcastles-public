-- SandCastles Migration 028: Assistant avatars
ALTER TABLE assistants ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE assistants ADD COLUMN IF NOT EXISTS avatar_prompt TEXT;
