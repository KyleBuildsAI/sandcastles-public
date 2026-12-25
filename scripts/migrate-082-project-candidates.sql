-- Migration 082 - Project candidates (synthesizer staging, Phase 3)
--
-- Same staging shape as workflow_candidates. The autoproject.synthesize
-- skill (Phase 3) emits a project scaffold that includes:
--   - project metadata (name, description, goals)
--   - memory seed (project-scoped facts to insert on approval)
--   - child workflow_candidates (one per goal, linked back here)
--   - NAS folder path
--
-- On approval the projects row is created, project-scoped memory rows
-- are inserted, child workflow_candidates are auto-approved, and (if
-- the folder_path is set) the directory is mkdir'd.

CREATE TABLE project_candidates (
    id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_prompt            TEXT NOT NULL,
    summary                  TEXT NOT NULL,
    proposed_name            TEXT NOT NULL,
    proposed_slug            TEXT NOT NULL,
    proposed_description     TEXT,
    proposed_goals           JSONB NOT NULL DEFAULT '[]',
    proposed_folder_path     TEXT,
    -- projects_memory_scope_check on the live projects table only
    -- accepts 'isolated' or 'shared' - match that vocabulary so the
    -- approval cascade doesn't reject our default.
    proposed_memory_scope    TEXT NOT NULL DEFAULT 'isolated',
    -- Memory seed: array of { subject, predicate, object, confidence?, category? }
    -- entries to insert into core_memory or facts on approval. Project-scoped.
    memory_seed              JSONB NOT NULL DEFAULT '[]',
    -- Child workflow candidates this project owns. Each is the UUID of
    -- a row already in workflow_candidates (the autoproject.synthesize
    -- skill drafts each goal as its own workflow_candidate first, then
    -- references them here). On approval, those children are
    -- auto-approved as well.
    child_workflow_candidate_ids UUID[] NOT NULL DEFAULT '{}',
    -- Recommended existing skills for this project's domain.
    recommended_skill_slugs  TEXT[] NOT NULL DEFAULT '{}',
    -- Synthesizer's estimates + gap report.
    estimated_cost_min_usd     NUMERIC(10,4),
    estimated_cost_max_usd     NUMERIC(10,4),
    estimated_duration_seconds INT,
    gap_report                 JSONB NOT NULL DEFAULT '[]',
    -- Status state machine.
    status                   TEXT NOT NULL DEFAULT 'pending_approval'
                             CHECK (status IN ('pending_approval','approved','edited','rejected','superseded')),
    rejection_reason         TEXT,
    -- When approved: the live project row created from this draft.
    approved_project_id      UUID REFERENCES projects(id) ON DELETE SET NULL,
    created_by               TEXT NOT NULL DEFAULT 'synthesizer-agent',
    created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    approved_at              TIMESTAMPTZ,
    rejected_at              TIMESTAMPTZ
);

CREATE INDEX idx_project_candidates_status     ON project_candidates (status);
CREATE INDEX idx_project_candidates_created_at ON project_candidates (created_at DESC);
