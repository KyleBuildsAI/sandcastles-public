-- 090: Extend workflow_runs.triggered_by to allow project_event.
ALTER TABLE workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_triggered_by_check;
ALTER TABLE workflow_runs ADD CONSTRAINT workflow_runs_triggered_by_check
  CHECK (triggered_by IN ('manual', 'webhook', 'cron', 'agent', 'test', 'chat_message', 'file_uploaded', 'project_event'));
