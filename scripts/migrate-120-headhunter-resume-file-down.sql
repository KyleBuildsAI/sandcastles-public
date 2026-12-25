-- Rollback for Migration 120: drop the stored resume file columns.
ALTER TABLE headhunter_config
  DROP COLUMN IF EXISTS resume_file,
  DROP COLUMN IF EXISTS resume_mime,
  DROP COLUMN IF EXISTS resume_uploaded_at;
