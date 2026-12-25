-- Durable owner-authored stages reuse voice_cli_jobs and its isolated executor.
CREATE TABLE IF NOT EXISTS voice_project_plans (
  id uuid PRIMARY KEY,
  root_job_id uuid NOT NULL REFERENCES voice_cli_jobs(task_id),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  stages jsonb NOT NULL CHECK (jsonb_typeof(stages)='array' AND jsonb_array_length(stages) BETWEEN 1 AND 6),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS voice_project_stage_runs (
  plan_id uuid NOT NULL REFERENCES voice_project_plans(id),
  stage_index integer NOT NULL CHECK (stage_index BETWEEN 0 AND 5),
  attempt integer NOT NULL CHECK (attempt > 0),
  job_id uuid NOT NULL UNIQUE REFERENCES voice_cli_jobs(task_id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (plan_id,stage_index,attempt)
);
