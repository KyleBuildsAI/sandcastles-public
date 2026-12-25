-- Down migration for 068: re-enable rows that were disabled by the
-- ghost-row sweep. Identifying them by the exact health_error_message
-- the sweep writes (no audit trail otherwise - could over-restore if
-- a row was disabled for a different reason).

UPDATE model_registry
   SET enabled = true,
       updated_at = NOW()
 WHERE enabled = false
   AND health_status = 'failed'
   AND health_error_category = 'invalid_model_name'
   AND health_error_message LIKE 'Not present in LiteLLM /v1/models - registry row is a ghost.%';
