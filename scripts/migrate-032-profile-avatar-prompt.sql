-- SandCastles Migration 032: Store the prompt used to generate the user profile avatar
ALTER TABLE user_profile ADD COLUMN IF NOT EXISTS avatar_prompt TEXT;
