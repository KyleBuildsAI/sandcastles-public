-- SandCastles Migration 057 - DOWN.
UPDATE model_registry SET release_date = NULL
WHERE provider IN ('openrouter', 'lm_studio')
  AND release_date IS NOT NULL;
