-- CLI jobs reuse tasks, projects, cost_log and the authenticated event stream.
CREATE TABLE IF NOT EXISTS voice_cli_jobs (
  task_id uuid PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  worker text NOT NULL CHECK (worker IN ('codex','claude')),
  source text NOT NULL,
  session_id text,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed')),
  workspace_path text,
  summary text,
  error text,
  billing_month date NOT NULL DEFAULT date_trunc('month', now() AT TIME ZONE 'UTC')::date,
  reserved_usd numeric(12,6) NOT NULL DEFAULT 0 CHECK (reserved_usd >= 0),
  cost_usd numeric(12,6),
  accounting_unknown boolean NOT NULL DEFAULT false,
  usage jsonb,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_cli_jobs_month ON voice_cli_jobs(worker,billing_month);
CREATE TABLE IF NOT EXISTS voice_cli_job_logs (
  id bigserial PRIMARY KEY,
  task_id uuid NOT NULL REFERENCES voice_cli_jobs(task_id) ON DELETE CASCADE,
  stream text NOT NULL CHECK (stream IN ('stdout','stderr','system')),
  line text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_cli_job_logs_task ON voice_cli_job_logs(task_id,id);
