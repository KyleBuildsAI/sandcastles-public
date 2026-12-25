-- 083: Wire schedules to workflows so cron-trigger workflows actually fire.
--
-- Before this migration a `schedules` row only had a `prompt` field - the
-- worker fed it to the agent planner. Trigger nodes inside workflows have
-- always carried a cron config in the UI, but nothing read it: saving a
-- workflow with mode=schedule did NOT register the cron with BullMQ.
--
-- After this migration:
--   * A schedule may carry EITHER a `prompt` (planner path) OR a
--     `workflow_id` (workflow-execution path), but not both. A CHECK
--     constraint enforces that.
--   * Saving a workflow with a scheduled trigger upserts a corresponding
--     schedules row (lib/workflows/schedule-sync.ts).
--   * Deleting a workflow cascade-deletes its schedule.

ALTER TABLE schedules ADD COLUMN workflow_id UUID
  REFERENCES workflows(id) ON DELETE CASCADE;

-- Relax prompt: it's only required for planner-path schedules now.
ALTER TABLE schedules ALTER COLUMN prompt DROP NOT NULL;

-- Exactly one of (prompt, workflow_id) must be set. The planner path
-- requires `prompt`; the workflow path requires `workflow_id`. Anything
-- else is an inconsistent row.
ALTER TABLE schedules ADD CONSTRAINT schedules_target_check CHECK (
  (workflow_id IS NULL AND prompt IS NOT NULL)
  OR
  (workflow_id IS NOT NULL AND prompt IS NULL)
);

-- One schedule per workflow. Workflows have exactly one trigger node by
-- design (the AI Generate prompt and the editor both enforce it), so a
-- UNIQUE on workflow_id keeps sync idempotent.
CREATE UNIQUE INDEX idx_schedules_workflow_id
  ON schedules(workflow_id) WHERE workflow_id IS NOT NULL;
