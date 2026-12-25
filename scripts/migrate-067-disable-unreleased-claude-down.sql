-- Down migration for 067. Restores claude-sonnet-4-7 and
-- claude-haiku-4-7 to the enabled+favorited state migration 030
-- seeded, with the speculative release dates migration 054 wrote.
-- Use only when Anthropic actually ships these models.

UPDATE model_registry
   SET enabled = true,
       favorited = true,
       release_date = '2026-02-04',
       health_status = NULL,
       health_error_category = NULL,
       health_error_message = NULL,
       updated_at = NOW()
 WHERE name = 'claude-sonnet-4-7';

UPDATE model_registry
   SET enabled = true,
       favorited = true,
       release_date = '2026-01-15',
       health_status = NULL,
       health_error_category = NULL,
       health_error_message = NULL,
       updated_at = NOW()
 WHERE name = 'claude-haiku-4-7';
