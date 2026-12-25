-- SandCastles Migration 060: Experiments → Harness Reliability Lab.
--
-- Extends the existing experiments table (kept intact for the legacy
-- routing/prompt/skill A/B engine) and adds three new tables that back
-- the harness lab: reusable per-prompt runs, per-step traces, and
-- staged router rule recommendations awaiting human approval.
--
-- The legacy A/B engine still uses experiments.experiment_type with
-- values routing|prompt|skill. The harness lab adds a *broader*
-- experiment_kind dimension on top: model_router, tool_reliability,
-- chaos, prompt_injection, freeform. When experiment_kind is set the
-- row participates in the harness lab; legacy rows have it NULL and
-- continue to behave exactly as before.

-- 1. Extend experiments with harness columns. All nullable so the
--    old POST /v1/experiments handler still works untouched.
ALTER TABLE experiments
  ADD COLUMN IF NOT EXISTS experiment_kind TEXT
    CHECK (experiment_kind IN ('model_router', 'tool_reliability', 'chaos', 'prompt_injection', 'freeform')),
  ADD COLUMN IF NOT EXISTS task_type TEXT,
  ADD COLUMN IF NOT EXISTS prompt TEXT,
  ADD COLUMN IF NOT EXISTS system_prompt TEXT,
  ADD COLUMN IF NOT EXISTS selected_models TEXT[],
  ADD COLUMN IF NOT EXISTS chaos_options JSONB,
  ADD COLUMN IF NOT EXISTS rubric JSONB;

-- The legacy CHECK on experiment_type forbids harness-only rows
-- because they don't fit routing/prompt/skill. Drop the constraint and
-- re-add it with a wildcard 'harness' bucket so harness experiments
-- can satisfy NOT NULL on experiment_type while still being typed
-- correctly via experiment_kind.
ALTER TABLE experiments DROP CONSTRAINT IF EXISTS experiments_experiment_type_check;
ALTER TABLE experiments ADD CONSTRAINT experiments_experiment_type_check
  CHECK (experiment_type IN ('routing', 'prompt', 'skill', 'harness'));

CREATE INDEX IF NOT EXISTS idx_experiments_kind ON experiments(experiment_kind)
  WHERE experiment_kind IS NOT NULL;

-- 2. harness_runs: one row per (experiment, model) attempt.
--    Replays insert a fresh row with replay_of set to the original.
CREATE TABLE IF NOT EXISTS harness_runs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  experiment_id   UUID NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
  model           TEXT NOT NULL,
  route           TEXT,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'running', 'success', 'error', 'partial')),
  output          TEXT,
  error_message   TEXT,
  latency_ms      INTEGER,
  input_tokens    INTEGER,
  output_tokens   INTEGER,
  estimated_cost  NUMERIC(12, 6),
  tool_calls      INTEGER NOT NULL DEFAULT 0,
  retry_count     INTEGER NOT NULL DEFAULT 0,
  scores          JSONB NOT NULL DEFAULT '{}'::JSONB,
  final_score     NUMERIC(5, 2),
  verdict         TEXT CHECK (verdict IN ('pass', 'fail', 'partial', NULL)),
  fallback_used   BOOLEAN NOT NULL DEFAULT FALSE,
  replay_of       UUID REFERENCES harness_runs(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_harness_runs_experiment ON harness_runs(experiment_id);
CREATE INDEX IF NOT EXISTS idx_harness_runs_model ON harness_runs(model);
CREATE INDEX IF NOT EXISTS idx_harness_runs_created ON harness_runs(created_at DESC);

-- 3. harness_trace_entries: ordered observable steps per run.
--    Operational telemetry only - never log internal model thoughts.
CREATE TABLE IF NOT EXISTS harness_trace_entries (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id      UUID NOT NULL REFERENCES harness_runs(id) ON DELETE CASCADE,
  step_index  INTEGER NOT NULL,
  step_type   TEXT NOT NULL,
  label       TEXT NOT NULL,
  model       TEXT,
  route       TEXT,
  tool        TEXT,
  status      TEXT NOT NULL DEFAULT 'success'
              CHECK (status IN ('pending', 'running', 'success', 'error', 'warning')),
  summary     TEXT,
  metadata    JSONB,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_trace_run ON harness_trace_entries(run_id, step_index);

-- 4. router_recommendations: staged routing rules from Model Router
--    Lab winners. Never auto-applied - a human must accept.
CREATE TABLE IF NOT EXISTS router_recommendations (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  experiment_id   UUID REFERENCES experiments(id) ON DELETE SET NULL,
  task_type       TEXT NOT NULL,
  winning_model   TEXT NOT NULL,
  fallback_model  TEXT,
  cheap_model     TEXT,
  reason          TEXT,
  proposed_rule   JSONB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'staged'
                  CHECK (status IN ('staged', 'accepted', 'rejected')),
  decided_by      TEXT,
  decided_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_router_recs_status ON router_recommendations(status);
CREATE INDEX IF NOT EXISTS idx_router_recs_task ON router_recommendations(task_type);
