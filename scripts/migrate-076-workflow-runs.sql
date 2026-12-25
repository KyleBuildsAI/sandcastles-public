-- Workflow execution traces.
--
-- workflow_runs: one row per execute call. Carries the inbound
--   payload, final output, status, timings, and a soft cap on cost
--   so an LLM-heavy workflow can't run away.
-- workflow_node_runs: one row per node executed in that run. Status
--   transitions: pending → running → succeeded | failed | skipped.
--   skipped covers condition branches not taken + wait-disabled.
--
-- The graph spec itself (nodes + edges) lives in workflows.nodes /
-- workflows.edges JSONB; we don't denormalize it here. A run captures
-- a snapshot reference (workflow_id) at start; if the spec changes
-- mid-run the snapshot keeps reading from workflows.* but the trace
-- still ties to the original execution by id.

CREATE TABLE IF NOT EXISTS workflow_runs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id     UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  triggered_by    TEXT NOT NULL DEFAULT 'manual',
  -- 'manual' | 'webhook' | 'cron' (future) | 'agent'
  status          TEXT NOT NULL DEFAULT 'running',
  -- 'running' | 'succeeded' | 'failed' | 'cancelled'
  payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
  output          JSONB,
  error_message   TEXT,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at    TIMESTAMPTZ,
  duration_ms     INTEGER,
  cost_usd        NUMERIC(10,6) NOT NULL DEFAULT 0,
  CHECK (status IN ('running','succeeded','failed','cancelled')),
  CHECK (triggered_by IN ('manual','webhook','cron','agent','test'))
);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_workflow ON workflow_runs(workflow_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_status   ON workflow_runs(status);

CREATE TABLE IF NOT EXISTS workflow_node_runs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id          UUID NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  node_id         TEXT NOT NULL,         -- React Flow node id (string in JSONB)
  node_type       TEXT NOT NULL,
  node_subtype    TEXT,
  status          TEXT NOT NULL DEFAULT 'pending',
  -- 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped'
  input_payload   JSONB,
  output_payload  JSONB,
  error_message   TEXT,
  started_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ,
  duration_ms     INTEGER,
  CHECK (status IN ('pending','running','succeeded','failed','skipped'))
);
CREATE INDEX IF NOT EXISTS idx_workflow_node_runs_run ON workflow_node_runs(run_id, started_at);
