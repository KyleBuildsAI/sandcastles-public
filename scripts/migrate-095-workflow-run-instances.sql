-- 095: workflow_run_instances - per-element fan-out trace for group nodes.
--
-- A group node (canvas type='group') reads an array off its upstream
-- input (data.inputArrayPath, JSONPath-ish dot notation) and runs its
-- child subgraph once per array element. This table stores one row
-- per element per run: the input element, the exit-node output, and
-- success/failure status.
--
-- Why a new table instead of reusing workflow_node_runs:
--   workflow_node_runs has unique-meaning rows keyed roughly by
--   (run_id, node_id). Per-element fan-out wants N rows for the SAME
--   child node id within the same run, which would either change that
--   table's semantics or pollute the per-node trace with what is
--   really an element-level rollup. Instead we keep workflow_node_runs
--   as "the executor's per-node trace" and add this table as "the
--   group's per-element rollup". A future schema migration may add
--   instance_id UUID NULL to workflow_node_runs to carry per-(child ×
--   instance) detail; that decision waits until the dashboard tells
--   us what it needs to render (Prompt 03).
--
-- Status set mirrors workflow_node_runs exactly: pending / running /
-- succeeded / failed / skipped. 'skipped' is reserved for future use
-- (e.g. a configurable failure policy that short-circuits remaining
-- instances on first failure - see TODO(brain) in the executor).

CREATE TABLE IF NOT EXISTS workflow_run_instances (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id          UUID NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  group_node_id   TEXT NOT NULL,
  instance_index  INT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending',
  input           JSONB,
  output          JSONB,
  error           TEXT,
  started_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (status IN ('pending','running','succeeded','failed','skipped')),
  UNIQUE (run_id, group_node_id, instance_index)
);

CREATE INDEX IF NOT EXISTS idx_wri_run_id ON workflow_run_instances(run_id);
CREATE INDEX IF NOT EXISTS idx_wri_status ON workflow_run_instances(status);
