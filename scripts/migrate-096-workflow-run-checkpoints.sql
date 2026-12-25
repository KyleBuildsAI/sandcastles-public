-- 096: workflow_run_checkpoints + 'paused' as a workflow_runs status.
--
-- Pauses fall out of synchronous executor semantics: when the walker
-- reaches a Checkpoint node it persists a row here, updates the run
-- to 'paused', and returns cleanly. The HTTP POST that triggered the
-- run resolves with status='paused'. Resume is a separate HTTP call
-- that hydrates ctx.outputs from workflow_node_runs (succeeded rows)
-- + the per-element rollup from workflow_run_instances, then walks
-- topo from downstream of the checkpoint. No BullMQ job state - the
-- run lives entirely in three tables (runs, node_runs, instances) +
-- now this fourth table for pause/resume bookkeeping.
--
-- upstream_snapshot stores the input that flowed INTO the checkpoint
-- on the original pass. Resume reuses it as the checkpoint's effective
-- output so downstream nodes see the same value they would have if
-- the pause had never happened. (Equivalent to writing the same
-- snapshot into ctx.outputs[checkpoint.id] on resume hydration.)
--
-- status set:
--   'awaiting'  → paused, waiting on a Continue click
--   'resumed'   → user clicked Continue, executor walked downstream
--   'cancelled' → reserved for a future "Cancel run" affordance; not
--                 written by anything in 04 but the constraint allows
--                 it so we don't need a follow-up migration when the
--                 cancel flow lands.

CREATE TABLE IF NOT EXISTS workflow_run_checkpoints (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id              UUID NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  checkpoint_node_id  TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'awaiting',
  upstream_snapshot   JSONB,
  paused_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resumed_at          TIMESTAMPTZ,
  resumed_by          TEXT,
  CHECK (status IN ('awaiting','resumed','cancelled')),
  UNIQUE (run_id, checkpoint_node_id)
);

CREATE INDEX IF NOT EXISTS idx_wrc_run_id ON workflow_run_checkpoints(run_id);
CREATE INDEX IF NOT EXISTS idx_wrc_status ON workflow_run_checkpoints(status);

-- Add 'paused' to workflow_runs.status. The original CHECK from
-- migrate-076 was ('running','succeeded','failed','cancelled'); this
-- replaces it with the same set + 'paused'. Drop-and-add is the only
-- way to mutate a CHECK constraint in postgres.
ALTER TABLE workflow_runs DROP CONSTRAINT IF EXISTS workflow_runs_status_check;
ALTER TABLE workflow_runs
  ADD CONSTRAINT workflow_runs_status_check
  CHECK (status IN ('running','succeeded','failed','cancelled','paused'));
