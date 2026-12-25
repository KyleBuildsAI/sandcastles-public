-- SandCastles Migration 121: Headhunter experience memory + full tailored resume.
--
-- When tailoring a resume to a job, the system must know what the candidate
-- ACTUALLY has experience with, so it can foreground real strengths and - just
-- as important - never invent or inflate a skill they don't have. This adds a
-- durable memory of the candidate's experience that Headhunter fills by asking
-- targeted questions as it works ("how many years with Kubernetes?").
--
--   headhunter_experience - one row per skill/topic:
--     has_experience: yes | no | some | unknown
--     years:          numeric, optional
--     detail:         free text ("used at Acme for CI/CD")
--     source:         asked (answered a generated question) | manual | resume
--
-- Plus a full tailored-resume column on jobs (the highlights column stays for
-- the short bullet list; this holds the complete rewritten resume the user can
-- edit and keep).

CREATE TABLE IF NOT EXISTS headhunter_experience (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  topic          text NOT NULL,
  label          text NOT NULL,
  has_experience text NOT NULL DEFAULT 'unknown'
    CONSTRAINT hh_exp_has_check CHECK (has_experience IN ('yes', 'no', 'some', 'unknown')),
  years          numeric,
  detail         text,
  source         text NOT NULL DEFAULT 'asked'
    CONSTRAINT hh_exp_source_check CHECK (source IN ('asked', 'manual', 'resume')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- One fact per topic (case-insensitive); drives ON CONFLICT upserts.
CREATE UNIQUE INDEX IF NOT EXISTS idx_hh_exp_topic ON headhunter_experience (lower(topic));

ALTER TABLE headhunter_jobs
  ADD COLUMN IF NOT EXISTS tailored_full_resume text,
  ADD COLUMN IF NOT EXISTS tailored_full_at timestamptz;

COMMENT ON TABLE headhunter_experience IS
  'Durable memory of the candidate''s real experience, so resume tailoring never fabricates skills.';
