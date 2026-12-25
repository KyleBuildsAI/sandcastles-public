-- 136: Headhunter - enable the major job boards via the internal SearXNG search
-- (Dice, LinkedIn, Indeed, Monster, ZipRecruiter, plus a broad Google-style
-- search). These boards publish no open feeds and block direct scraping, so the
-- new sources go through the sandcastles-searxng meta-search, which aggregates
-- multiple engines for redundancy. See services/api/src/lib/headhunter/board-search.ts.

-- Append the new source ids to the existing single config row, idempotently:
-- each clause is a no-op when the id is already present, so re-running is safe.
UPDATE headhunter_config
SET sources = sources
  || CASE WHEN sources ? 'dice'         THEN '[]'::jsonb ELSE '["dice"]'::jsonb END
  || CASE WHEN sources ? 'linkedin'     THEN '[]'::jsonb ELSE '["linkedin"]'::jsonb END
  || CASE WHEN sources ? 'indeed'       THEN '[]'::jsonb ELSE '["indeed"]'::jsonb END
  || CASE WHEN sources ? 'monster'      THEN '[]'::jsonb ELSE '["monster"]'::jsonb END
  || CASE WHEN sources ? 'ziprecruiter' THEN '[]'::jsonb ELSE '["ziprecruiter"]'::jsonb END
  || CASE WHEN sources ? 'googlejobs'   THEN '[]'::jsonb ELSE '["googlejobs"]'::jsonb END,
  updated_at = now()
WHERE id = 1;
