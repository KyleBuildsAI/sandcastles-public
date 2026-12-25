-- Migration 016: Schedules table + tasks.schedule_id FK
-- v1.1.0 Step 7: User-defined recurring tasks via cron expressions

CREATE TABLE IF NOT EXISTS schedules (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text NOT NULL,
  description     text,
  cron            text NOT NULL,
  timezone        text NOT NULL DEFAULT 'America/Los_Angeles',
  prompt          text NOT NULL,
  assistant_id    uuid REFERENCES assistants(id),
  project_id      uuid REFERENCES projects(id) ON DELETE SET NULL,
  conversation_id uuid REFERENCES conversations(id) ON DELETE SET NULL,
  enabled         boolean NOT NULL DEFAULT true,
  last_run_at     timestamptz,
  next_run_at     timestamptz,
  run_count       integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT NOW(),
  updated_at      timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_schedules_enabled ON schedules(enabled) WHERE enabled = true;
CREATE INDEX IF NOT EXISTS idx_schedules_next_run ON schedules(next_run_at) WHERE enabled = true;

ALTER TABLE tasks ADD COLUMN IF NOT EXISTS schedule_id uuid REFERENCES schedules(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_tasks_schedule_id ON tasks(schedule_id) WHERE schedule_id IS NOT NULL;
