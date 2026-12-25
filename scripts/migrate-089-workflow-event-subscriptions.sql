-- 089: Wire project_event trigger nodes to internal event sources.
--
-- The "Project event" trigger mode in the workflow editor has always
-- carried an event_source select (task_completed, agent_run_failed,
-- wallet_alert, schedule_fired, memory_changed), but nothing read it.
-- Saving a workflow with mode=project_event did NOT subscribe it to
-- anything - none of those events ever fired the workflow.
--
-- After this migration:
--   * `workflow_event_subscriptions` maps each project_event trigger
--     node to a workflow + event_source filter (NULL = any source -
--     reserved; the editor always picks one).
--   * Saving a workflow with project_event triggers upserts these
--     rows (lib/workflows/event-trigger-sync.ts).
--   * Producer sites call emitProjectEvent(source, payload) which
--     fans out to matching subscriptions
--     (lib/workflows/event-trigger-fire.ts).

CREATE TABLE workflow_event_subscriptions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id     UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  trigger_node_id TEXT NOT NULL,
  event_source    TEXT NOT NULL,
  enabled         BOOLEAN NOT NULL DEFAULT true,
  hit_count       INTEGER NOT NULL DEFAULT 0,
  last_hit_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workflow_id, trigger_node_id),
  CHECK (event_source IN ('task_completed', 'agent_run_failed', 'wallet_alert', 'schedule_fired', 'memory_changed'))
);

-- Producer sites lookup by event_source. Partial index keeps it
-- minimal - only enabled rows are ever fanned to.
CREATE INDEX idx_event_subs_source
  ON workflow_event_subscriptions(event_source)
  WHERE enabled = true;
