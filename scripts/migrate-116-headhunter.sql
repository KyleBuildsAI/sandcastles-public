-- 116: Headhunter - job scraping, resume scoring, in-app CSV. Brings the
-- OpenClaw "job-radar" pipeline into SandCastles (no Google OAuth).

-- Single-row config (id = 1).
CREATE TABLE IF NOT EXISTS headhunter_config (
  id             int PRIMARY KEY DEFAULT 1,
  resume_text    text NOT NULL DEFAULT '',
  resume_name    text NOT NULL DEFAULT '',
  search_queries jsonb NOT NULL DEFAULT '["AI Engineer","Machine Learning Engineer","Data Analyst"]'::jsonb,
  locations      jsonb NOT NULL DEFAULT '["Remote","San Francisco, CA"]'::jsonb,
  sources        jsonb NOT NULL DEFAULT '["remoteok","remotive","arbeitnow","jobicy","themuse","hnhiring"]'::jsonb,
  min_score      int  NOT NULL DEFAULT 55,
  us_only        boolean NOT NULL DEFAULT true,
  schedule_cron  text NOT NULL DEFAULT '0 7 * * *',
  schedule_enabled boolean NOT NULL DEFAULT false,
  last_run_at    timestamptz,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT headhunter_config_singleton CHECK (id = 1)
);
INSERT INTO headhunter_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Scraped + scored jobs. url_hash dedups exact URLs; (title,company) dedups
-- the same role across sources.
CREATE TABLE IF NOT EXISTS headhunter_jobs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source       text NOT NULL,
  external_id  text,
  url          text NOT NULL,
  url_hash     text NOT NULL,
  title        text NOT NULL DEFAULT '',
  company      text NOT NULL DEFAULT '',
  location     text NOT NULL DEFAULT '',
  remote       boolean NOT NULL DEFAULT false,
  salary       text,
  salary_min   int,
  salary_max   int,
  description  text NOT NULL DEFAULT '',
  posted_at    timestamptz,
  score        int,
  explanation  text,
  extracted_requirements jsonb NOT NULL DEFAULT '[]'::jsonb,
  matching_skills jsonb NOT NULL DEFAULT '[]'::jsonb,
  missing_skills  jsonb NOT NULL DEFAULT '[]'::jsonb,
  status       text NOT NULL DEFAULT 'new',   -- new | applied | interview | rejected | skipped
  filtered     boolean NOT NULL DEFAULT false,
  filtered_reason text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS headhunter_jobs_url_hash_idx ON headhunter_jobs (url_hash);
CREATE INDEX IF NOT EXISTS headhunter_jobs_score_idx  ON headhunter_jobs (score DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS headhunter_jobs_status_idx ON headhunter_jobs (status);
CREATE INDEX IF NOT EXISTS headhunter_jobs_dedup_idx  ON headhunter_jobs (lower(title), lower(company));

-- Run history (one row per pipeline run).
CREATE TABLE IF NOT EXISTS headhunter_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status      text NOT NULL DEFAULT 'running', -- running | done | error
  trigger     text NOT NULL DEFAULT 'manual',  -- manual | schedule
  scraped     int NOT NULL DEFAULT 0,
  new_jobs    int NOT NULL DEFAULT 0,
  scored      int NOT NULL DEFAULT 0,
  filtered    int NOT NULL DEFAULT 0,
  error       text,
  per_source  jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS headhunter_runs_started_idx ON headhunter_runs (started_at DESC);
