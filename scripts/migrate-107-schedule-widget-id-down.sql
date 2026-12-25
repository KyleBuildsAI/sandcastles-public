-- SandCastles Migration 107 (DOWN) - reverses the widget schedule target.
-- Restores the migrate-083 two-way CHECK. This fails if any widget-target
-- schedules still exist (they violate the restored constraint); remove them
-- before rolling back.

DROP INDEX IF EXISTS idx_schedules_widget_id;
ALTER TABLE schedules DROP CONSTRAINT IF EXISTS schedules_target_check;
ALTER TABLE schedules ADD CONSTRAINT schedules_target_check CHECK (
  (workflow_id IS NULL AND prompt IS NOT NULL)
  OR
  (workflow_id IS NOT NULL AND prompt IS NULL)
);
ALTER TABLE schedules DROP COLUMN IF EXISTS widget_id;
