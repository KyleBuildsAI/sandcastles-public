DROP INDEX IF EXISTS idx_schedules_workflow_id;
ALTER TABLE schedules DROP CONSTRAINT IF EXISTS schedules_target_check;
ALTER TABLE schedules ALTER COLUMN prompt SET NOT NULL;
ALTER TABLE schedules DROP COLUMN IF EXISTS workflow_id;
