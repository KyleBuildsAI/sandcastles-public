-- Rollback for Migration 121.
ALTER TABLE headhunter_jobs
  DROP COLUMN IF EXISTS tailored_full_resume,
  DROP COLUMN IF EXISTS tailored_full_at;
DROP TABLE IF EXISTS headhunter_experience;
