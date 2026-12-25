-- 117: Headhunter profile + filters + tailoring.
-- Target-role profile, scraping/recommend filters, and per-job tailored
-- cover letter + resume highlights.

ALTER TABLE headhunter_config
  ADD COLUMN IF NOT EXISTS target_role  text NOT NULL DEFAULT 'AI Engineer',
  ADD COLUMN IF NOT EXISTS min_salary   int,            -- USD/year floor (null = no floor)
  ADD COLUMN IF NOT EXISTS remote_only  boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS notify_enabled   boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS notify_min_score int NOT NULL DEFAULT 80;

ALTER TABLE headhunter_jobs
  ADD COLUMN IF NOT EXISTS cover_letter    text,
  ADD COLUMN IF NOT EXISTS tailored_resume text,
  ADD COLUMN IF NOT EXISTS tailored_at     timestamptz,
  ADD COLUMN IF NOT EXISTS notified        boolean NOT NULL DEFAULT false;
