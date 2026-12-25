-- 121: user-controllable models for Headhunter scoring + tailoring. NULL means
-- "use the built-in default" (claude-haiku for scoring, claude-sonnet for
-- tailoring), so existing rows keep working.
ALTER TABLE headhunter_config
  ADD COLUMN IF NOT EXISTS score_model  text,
  ADD COLUMN IF NOT EXISTS tailor_model text;
