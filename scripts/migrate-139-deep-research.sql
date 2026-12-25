-- 139: Deep Research. An orchestrator-worker research pipeline (like OpenAI /
-- Anthropic "deep research"): a lead agent decomposes a question into focused
-- sub-questions, parallel subagents search + read many sources, and a synthesis
-- pass combines everything into one comprehensive report.
CREATE TABLE IF NOT EXISTS deep_research_runs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  question      TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'planning'
                  CHECK (status IN ('planning', 'researching', 'synthesizing', 'done', 'error')),
  title         TEXT,
  plan          JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{ sub_question, queries[] }]
  sections      JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{ subQuestion, findings, sourceCount }]
  report        TEXT,                                  -- final markdown report
  progress      JSONB NOT NULL DEFAULT '[]'::jsonb,   -- [{ at, msg }] live step log
  sources_count INTEGER NOT NULL DEFAULT 0,
  model         TEXT,
  error         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_deep_research_runs_created ON deep_research_runs(created_at DESC);

CREATE TABLE IF NOT EXISTS deep_research_sources (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id       UUID NOT NULL REFERENCES deep_research_runs(id) ON DELETE CASCADE,
  sub_question TEXT,
  title        TEXT,
  url          TEXT NOT NULL,
  snippet      TEXT,
  scraped      BOOLEAN NOT NULL DEFAULT false,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (run_id, url)
);
CREATE INDEX IF NOT EXISTS idx_deep_research_sources_run ON deep_research_sources(run_id);
