-- Down for 126: restore the prior default and drop the newly-added source ids
-- from the config row (leaves USAJobs untouched - it was never auto-added).
ALTER TABLE headhunter_config
  ALTER COLUMN sources SET DEFAULT
    '["remoteok","remotive","arbeitnow","jobicy","themuse","hnhiring"]'::jsonb;

UPDATE headhunter_config
SET sources = (
  SELECT COALESCE(jsonb_agg(elem ORDER BY ord), '[]'::jsonb)
  FROM jsonb_array_elements_text(sources) WITH ORDINALITY AS a(elem, ord)
  WHERE elem NOT IN ('weworkremotely', 'himalayas', 'workingnomads', 'toptech')
),
  updated_at = now()
WHERE id = 1;
