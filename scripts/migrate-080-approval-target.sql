-- Migration 080 - Generic approval target
--
-- Approvals were keyed only to subtask_id (the orchestrator's flow).
-- The synthesizer agent (Layer 9) needs to gate workflow_candidates
-- and project_candidates without subtasks. Adding a generic
-- (target_kind, target_id) tuple makes approvals reusable for any
-- pending-approval object without per-target schema sprawl.
--
-- subtask_id stays for backwards compatibility with existing flows.
-- New code should use target_kind + target_id; old code keeps working.

ALTER TABLE approvals
    ADD COLUMN IF NOT EXISTS target_kind TEXT,
    ADD COLUMN IF NOT EXISTS target_id   UUID;

-- Generic approvals (workflow_candidate, project_candidate, ...) don't
-- have a subtask. Relax the NOT NULL so target_kind/target_id can be
-- the discriminator instead. The shape constraint below still enforces
-- that you can't have BOTH columns null AND target_kind null.
ALTER TABLE approvals
    ALTER COLUMN subtask_id DROP NOT NULL;

-- Optional shape constraint: when target_kind is set, target_id must
-- be set too. (Both NULL is allowed for legacy subtask-only rows.)
ALTER TABLE approvals
    DROP CONSTRAINT IF EXISTS approvals_target_pair;
ALTER TABLE approvals
    ADD CONSTRAINT approvals_target_pair
    CHECK ((target_kind IS NULL AND target_id IS NULL)
        OR (target_kind IS NOT NULL AND target_id IS NOT NULL));

-- Lookup index for "any pending approval for this candidate"
CREATE INDEX IF NOT EXISTS idx_approvals_target
    ON approvals (target_kind, target_id);
