-- Disable claude-sonnet-4-7 and claude-haiku-4-7 - these models have
-- not actually shipped from Anthropic yet. Earlier migration 030
-- seeded them as enabled + favorited with speculative release dates
-- (migration 054 set 2026-02-04 / 2026-01-15) - both dates have
-- since passed without the actual model release, so the rows have
-- been advertising non-existent endpoints.
--
-- Effects:
--   - enabled=false  → drops them from selection dropdowns + agent
--                      defaults + the registry sync sweep skips them
--                      (only checks WHERE enabled = true)
--   - favorited=false → removes the "favorited" pin in the UI
--   - release_date=NULL → clear the misleading dates
--   - health_status='failed' + category='invalid_model_name'
--                      + explicit message → if anything still tries
--                      to select them by name, validateModelForExecution
--                      rejects with the right reason in the UI

UPDATE model_registry
   SET enabled = false,
       favorited = false,
       release_date = NULL,
       health_status = 'failed',
       health_error_category = 'invalid_model_name',
       health_error_message = 'Model not yet released by Anthropic. Disabled in registry; re-enable when actually shipped.',
       updated_at = NOW()
 WHERE name IN ('claude-sonnet-4-7', 'claude-haiku-4-7');
