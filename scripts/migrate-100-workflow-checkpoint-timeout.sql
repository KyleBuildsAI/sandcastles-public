-- 100: workflow_run_checkpoints.timeout_at + partial index for the sweep.
--
-- Backs the `timeout` policy added to Checkpoint nodes. When a checkpoint
-- pauses with policy='timeout', the executor writes timeout_at as
-- NOW() + (timeoutSeconds * INTERVAL '1 second') in the same INSERT as
-- the pause row. The KAIROS scheduler runs a second repeatable
-- (workflow-checkpoint-timeout-sweep) every 60s that SELECTs awaiting
-- rows past their timeout_at and calls resumeWorkflow with
-- resumed_by='timeout'.
--
-- Column is NULLABLE: manual and auto_when policies never set it. The
-- partial index covers exactly the sweep query's WHERE clause, so the
-- hot path is an indexed range scan even at large checkpoint volumes.
--
-- Worst-case latency for timeout fire: timeoutSeconds + 60s (one
-- KAIROS tick interval). Documented at the case "checkpoint" call
-- site in executor.ts.

ALTER TABLE workflow_run_checkpoints
  ADD COLUMN timeout_at TIMESTAMPTZ;

CREATE INDEX idx_wrc_timeout
  ON workflow_run_checkpoints (timeout_at)
  WHERE timeout_at IS NOT NULL AND status = 'awaiting';
