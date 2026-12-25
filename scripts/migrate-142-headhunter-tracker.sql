-- Headhunter job tracker fields (Teal/Huntr-style): favorites + per-job notes.
-- Status stays an unconstrained text column; the API now also accepts 'offer'.
ALTER TABLE headhunter_jobs ADD COLUMN IF NOT EXISTS favorite boolean NOT NULL DEFAULT false;
ALTER TABLE headhunter_jobs ADD COLUMN IF NOT EXISTS notes text NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS headhunter_jobs_favorite_idx ON headhunter_jobs (favorite) WHERE favorite;
