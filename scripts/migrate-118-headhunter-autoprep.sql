-- 118: Headhunter Phase 2 - email alerts + auto-prepare.
-- Auto-prepare = on each run, auto-generate the full application package
-- (cover letter + tailored resume) for the top new matches, so they're ready
-- to review and apply. (True browser auto-submit needs a browser runtime the
-- API container doesn't have; this prepares everything for one-click apply.)
ALTER TABLE headhunter_config
  ADD COLUMN IF NOT EXISTS auto_prepare_enabled   boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS auto_prepare_min_score int NOT NULL DEFAULT 80,
  ADD COLUMN IF NOT EXISTS auto_prepare_daily_cap int NOT NULL DEFAULT 5;
