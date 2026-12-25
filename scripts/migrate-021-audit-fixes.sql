-- M19. Index on messages.task_id
CREATE INDEX IF NOT EXISTS idx_messages_task_id ON messages(task_id) WHERE task_id IS NOT NULL;

-- M20. Add updated_at to tasks and subtasks
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();
ALTER TABLE subtasks ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT NOW();

-- M21. schedules.assistant_id ON DELETE SET NULL
ALTER TABLE schedules DROP CONSTRAINT IF EXISTS schedules_assistant_id_fkey;
ALTER TABLE schedules ADD CONSTRAINT schedules_assistant_id_fkey FOREIGN KEY (assistant_id) REFERENCES assistants(id) ON DELETE SET NULL;

-- M22. subtasks.assistant_id ON DELETE SET NULL
ALTER TABLE subtasks DROP CONSTRAINT IF EXISTS subtasks_assistant_id_fkey;
ALTER TABLE subtasks ADD CONSTRAINT subtasks_assistant_id_fkey FOREIGN KEY (assistant_id) REFERENCES assistants(id) ON DELETE SET NULL;

-- L12. experiments winner CHECK clarity
ALTER TABLE experiments DROP CONSTRAINT IF EXISTS experiments_winner_check;
ALTER TABLE experiments ADD CONSTRAINT experiments_winner_check CHECK (winner IS NULL OR winner IN ('a', 'b'));

-- L14. facts.project_id FK
ALTER TABLE facts DROP CONSTRAINT IF EXISTS facts_project_id_fkey;
ALTER TABLE facts ADD CONSTRAINT facts_project_id_fkey FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE SET NULL;

-- L15. log_entries task_id/subtask_id: No FK added because log_entries is a
-- fire-and-forget log; strict FKs would block task deletion on orphaned rows.
-- This is a design decision, not an oversight.
