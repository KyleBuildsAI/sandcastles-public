-- 091: Add workflow_run_failed as a project_event source.
--
-- Closes the loop on workflow visibility - users can now build an
-- "alerter" workflow that listens for workflow_run_failed and fans
-- out to Discord/Telegram/push via the existing notify nodes.
-- The executor guards against cascade by NOT emitting this event
-- when the failing run itself was triggered by project_event.

ALTER TABLE workflow_event_subscriptions DROP CONSTRAINT IF EXISTS workflow_event_subscriptions_event_source_check;
ALTER TABLE workflow_event_subscriptions ADD CONSTRAINT workflow_event_subscriptions_event_source_check
  CHECK (event_source IN ('task_completed', 'agent_run_failed', 'wallet_alert', 'schedule_fired', 'memory_changed', 'workflow_run_failed'));
