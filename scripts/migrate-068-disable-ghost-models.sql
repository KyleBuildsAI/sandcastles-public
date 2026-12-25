-- Disable ghost model_registry rows: enabled=true AND
-- health_status='failed' AND health_error_category='invalid_model_name'.
--
-- These are rows whose litellm_model the gateway doesn't recognize
-- ("Invalid model name passed in model=…"). The boot sweep at
-- lib/model-config-sync.ts marks them failed but leaves them
-- enabled, so they keep polluting selection dropdowns. Disable them
-- here as a one-shot cleanup; lib/model-config-sync.ts is being
-- updated in the same change so future ghosts get disabled at boot.
--
-- Recovery path: when a missing model is re-added to
-- config/litellm/config.yaml AND the row is re-enabled in the UI,
-- the next health check returns 'working' and validateModelForExecution
-- accepts it again. No data is lost - usage stats / fallback chains
-- / favorited flags are preserved.

UPDATE model_registry
   SET enabled = false,
       updated_at = NOW()
 WHERE enabled = true
   AND health_status = 'failed'
   AND health_error_category = 'invalid_model_name';
