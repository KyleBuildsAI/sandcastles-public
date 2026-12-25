ALTER TABLE workflow_event_subscriptions DROP CONSTRAINT IF EXISTS workflow_event_subscriptions_event_source_check;
ALTER TABLE workflow_event_subscriptions ADD CONSTRAINT workflow_event_subscriptions_event_source_check
  CHECK (event_source IN ('task_completed', 'agent_run_failed', 'wallet_alert', 'schedule_fired', 'memory_changed'));
