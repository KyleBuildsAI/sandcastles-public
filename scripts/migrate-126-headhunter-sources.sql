-- 126: Headhunter - enable the new reputable no-auth scraping sources
-- (We Work Remotely via RSS, Himalayas, Working Nomads) plus the new top-tech
-- company board. USAJobs is intentionally left off by default (it needs a free
-- API key), but is available in the catalog to toggle on once configured.

-- Fresh installs get every no-auth source enabled out of the box.
ALTER TABLE headhunter_config
  ALTER COLUMN sources SET DEFAULT
    '["remoteok","remotive","arbeitnow","jobicy","themuse","hnhiring","weworkremotely","himalayas","workingnomads","aicompanies","toptech"]'::jsonb;

-- Append the new sources to the existing single config row, idempotently:
-- each clause is a no-op if the id is already present, so re-running is safe.
UPDATE headhunter_config
SET sources = sources
  || CASE WHEN sources ? 'weworkremotely' THEN '[]'::jsonb ELSE '["weworkremotely"]'::jsonb END
  || CASE WHEN sources ? 'himalayas'      THEN '[]'::jsonb ELSE '["himalayas"]'::jsonb END
  || CASE WHEN sources ? 'workingnomads'  THEN '[]'::jsonb ELSE '["workingnomads"]'::jsonb END
  || CASE WHEN sources ? 'toptech'        THEN '[]'::jsonb ELSE '["toptech"]'::jsonb END,
  updated_at = now()
WHERE id = 1;
