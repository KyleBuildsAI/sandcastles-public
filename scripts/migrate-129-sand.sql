-- SAND - fully autonomous coding agents.
-- Runs long-lived agents that plan → write → test → review → open a PR on
-- their own, each in its own throwaway sandbox. No human approval gates:
-- the safety model is isolation (sandbox) + test-verification, not sign-off.

-- Singleton autonomous policy. There is exactly one row (id = TRUE).
CREATE TABLE IF NOT EXISTS sand_config (
  id                  BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  default_model       TEXT    NOT NULL DEFAULT 'auto',
  max_parallel        INT     NOT NULL DEFAULT 3,
  max_iterations      INT     NOT NULL DEFAULT 8,
  test_command        TEXT    NOT NULL DEFAULT 'npm test',
  require_green_tests BOOLEAN NOT NULL DEFAULT TRUE,   -- test-verified completion
  auto_open_pr        BOOLEAN NOT NULL DEFAULT TRUE,
  network_egress      BOOLEAN NOT NULL DEFAULT FALSE,  -- sandbox egress off by default
  memory_enabled      BOOLEAN NOT NULL DEFAULT TRUE,   -- cross-run knowledge base
  allowed_commands    TEXT[]  NOT NULL DEFAULT ARRAY['git','npm','pnpm','node','python','pytest','ls','cat','grep','sed','make'],
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO sand_config (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING;

-- One autonomous run = one task handed off to one agent in one sandbox.
CREATE TABLE IF NOT EXISTS sand_runs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title         TEXT NOT NULL,
  task          TEXT NOT NULL,                  -- the natural-language hand-off
  target_repo   TEXT,
  target_branch TEXT NOT NULL DEFAULT 'main',
  model         TEXT,
  -- queued|provisioning|planning|coding|testing|reviewing|succeeded|failed|cancelled
  status        TEXT NOT NULL DEFAULT 'queued',
  phase         TEXT,                           -- human-readable current step
  progress      INT  NOT NULL DEFAULT 0,        -- 0..100
  sandbox_id    TEXT,
  sandbox_path  TEXT,
  plan          JSONB,                          -- [{step, detail, status}]
  diff_summary  TEXT,
  files_changed INT NOT NULL DEFAULT 0,
  lines_added   INT NOT NULL DEFAULT 0,
  lines_removed INT NOT NULL DEFAULT 0,
  tests_total   INT NOT NULL DEFAULT 0,
  tests_passed  INT NOT NULL DEFAULT 0,
  tests_failed  INT NOT NULL DEFAULT 0,
  iterations    INT NOT NULL DEFAULT 0,
  branch_name   TEXT,
  pr_url        TEXT,
  cost_usd      NUMERIC(10,4) NOT NULL DEFAULT 0,
  duration_ms   BIGINT,
  owner         TEXT NOT NULL DEFAULT 'system',
  error         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS sand_runs_status_idx  ON sand_runs (status);
CREATE INDEX IF NOT EXISTS sand_runs_created_idx ON sand_runs (created_at DESC);

-- Per-run timeline + logs (streamed to the UI).
CREATE TABLE IF NOT EXISTS sand_events (
  id      BIGSERIAL PRIMARY KEY,
  run_id  UUID NOT NULL REFERENCES sand_runs(id) ON DELETE CASCADE,
  ts      TIMESTAMPTZ NOT NULL DEFAULT now(),
  level   TEXT NOT NULL DEFAULT 'info',         -- info|warn|error|success|command
  phase   TEXT,
  message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sand_events_run_idx ON sand_events (run_id, ts);

-- Cross-run knowledge base (the agents' "memory" - conventions, gotchas).
CREATE TABLE IF NOT EXISTS sand_memory (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title         TEXT NOT NULL,
  content       TEXT NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'learning', -- learning|convention|gotcha|fact
  source_run_id UUID REFERENCES sand_runs(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sand_memory_created_idx ON sand_memory (created_at DESC);
