-- Down for 127: restore the migration-126 default and collapse the individual
-- company sources back to the two aggregate ids (aicompanies, toptech).
ALTER TABLE headhunter_config
  ALTER COLUMN sources SET DEFAULT
    '["remoteok","remotive","arbeitnow","jobicy","themuse","hnhiring","weworkremotely","himalayas","workingnomads","aicompanies","toptech"]'::jsonb;

UPDATE headhunter_config
SET sources = (
  SELECT COALESCE(jsonb_agg(DISTINCT elem), '[]'::jsonb) || '["aicompanies","toptech"]'::jsonb
  FROM jsonb_array_elements_text(sources) AS a(elem)
  WHERE elem NOT LIKE 'co:%'
),
  updated_at = now()
WHERE id = 1 AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(sources) AS a(elem) WHERE elem LIKE 'co:%');
