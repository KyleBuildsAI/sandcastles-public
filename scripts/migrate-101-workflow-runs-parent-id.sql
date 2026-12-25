-- 101: workflow_runs.parent_run_id for the workflow:invoke node (Prompt C).
--
-- A workflow can now spawn child runs from inside a parent run via the
-- workflow_invoke node. The parent_run_id column records the chain so:
--   (1) the depth-cap walk can find the current nesting depth via a
--       recursive CTE that follows parent_run_id upward;
--   (2) the dashboard / observability layers can render parent → child
--       hierarchies if needed.
--
-- Nullable: most runs have no parent (they're root-level invocations
-- via manual / webhook / cron / etc.). Only sub-workflow runs spawned
-- by a workflow_invoke node get a parent_run_id set.
--
-- ON DELETE SET NULL on the FK: if the parent's run row is deleted
-- (cleanup, manual purge), the child run survives as a root-level
-- historical record rather than cascading away with the parent.
-- Cascading would lose audit history.
--
-- Partial index on the non-null subset since most rows have NULL here.
-- Used by the depth-cap recursive CTE and any parent → children query.

ALTER TABLE workflow_runs
  ADD COLUMN parent_run_id UUID REFERENCES workflow_runs(id) ON DELETE SET NULL;

CREATE INDEX idx_workflow_runs_parent
  ON workflow_runs(parent_run_id)
  WHERE parent_run_id IS NOT NULL;
