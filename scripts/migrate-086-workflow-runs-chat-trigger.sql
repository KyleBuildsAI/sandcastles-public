-- 086: Extend workflow_runs.triggered_by to allow chat_message.
--
-- Migration 076 created the table with CHECK (triggered_by IN
-- ('manual','webhook','cron','agent','test')). Phase 9 (chat_message
-- trigger) needs a new value. Drop + re-add is the only path on
-- Postgres for an enum-like check constraint.

ALTER TABLE workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_triggered_by_check;
ALTER TABLE workflow_runs ADD CONSTRAINT workflow_runs_triggered_by_check
  CHECK (triggered_by IN ('manual', 'webhook', 'cron', 'agent', 'test', 'chat_message'));
