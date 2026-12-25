-- SandCastles Migration 107: Widget schedule target (Tier B).
-- Adds a third schedule target beside prompt and workflow_id (migrate-083):
-- a cron schedule can now invoke a widget (lib/schedules.ts runScheduledWidget).
-- Existing rows already satisfy the new CHECK (each has exactly one of
-- prompt/workflow_id set), so no data migration is needed.

ALTER TABLE schedules ADD COLUMN IF NOT EXISTS widget_id UUID
  REFERENCES widgets(id) ON DELETE CASCADE;

ALTER TABLE schedules DROP CONSTRAINT IF EXISTS schedules_target_check;
ALTER TABLE schedules ADD CONSTRAINT schedules_target_check CHECK (
  (prompt IS NOT NULL)::int + (workflow_id IS NOT NULL)::int + (widget_id IS NOT NULL)::int = 1
);

CREATE INDEX IF NOT EXISTS idx_schedules_widget_id
  ON schedules(widget_id) WHERE widget_id IS NOT NULL;
