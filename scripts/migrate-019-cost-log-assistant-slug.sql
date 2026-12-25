ALTER TABLE cost_log ADD COLUMN IF NOT EXISTS assistant_slug text;
CREATE INDEX IF NOT EXISTS idx_cost_log_assistant ON cost_log(assistant_slug) WHERE assistant_slug IS NOT NULL;
