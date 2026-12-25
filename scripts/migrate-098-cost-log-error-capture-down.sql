DROP INDEX IF EXISTS idx_cost_log_model_created;

ALTER TABLE cost_log
  DROP COLUMN IF EXISTS error_message,
  DROP COLUMN IF EXISTS error_class,
  DROP COLUMN IF EXISTS status;
