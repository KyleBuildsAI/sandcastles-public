-- 140: Deep Research inline citations. Stores the globally-numbered list of
-- cited sources [{ n, title, url }] so the report's [n] markers can render as
-- clickable citation bubbles that link to the real source.
ALTER TABLE deep_research_runs
  ADD COLUMN IF NOT EXISTS citations JSONB NOT NULL DEFAULT '[]'::jsonb;
