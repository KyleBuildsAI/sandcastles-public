-- SandCastles Migration 060 - DOWN.
DROP TABLE IF EXISTS router_recommendations;
DROP TABLE IF EXISTS harness_trace_entries;
DROP TABLE IF EXISTS harness_runs;

DROP INDEX IF EXISTS idx_experiments_kind;

ALTER TABLE experiments DROP CONSTRAINT IF EXISTS experiments_experiment_type_check;
ALTER TABLE experiments ADD CONSTRAINT experiments_experiment_type_check
  CHECK (experiment_type IN ('routing', 'prompt', 'skill'));

ALTER TABLE experiments
  DROP COLUMN IF EXISTS rubric,
  DROP COLUMN IF EXISTS chaos_options,
  DROP COLUMN IF EXISTS selected_models,
  DROP COLUMN IF EXISTS system_prompt,
  DROP COLUMN IF EXISTS prompt,
  DROP COLUMN IF EXISTS task_type,
  DROP COLUMN IF EXISTS experiment_kind;
