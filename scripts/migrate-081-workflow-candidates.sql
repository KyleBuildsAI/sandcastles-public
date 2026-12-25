-- Migration 081 - Workflow candidates (synthesizer staging)
--
-- The synthesizer agent (Layer 9) emits drafts that wait for explicit
-- user approval before becoming live workflows. Modeled after both
-- skill_candidates (the AutoSkill mirror Alex requested) AND plan_cards
-- (which already has the cost/duration estimate fields the approval
-- gate displays).
--
-- Status transitions:
--   pending_approval → approved   (becomes a row in workflows)
--   pending_approval → edited     (user tweaked, awaiting re-approval)
--   pending_approval → rejected   (with optional reason)
--   pending_approval → superseded (a newer draft replaced this one)

CREATE TABLE workflow_candidates (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- Origin task / prompt - what the user asked the synthesizer to make.
    source_prompt             TEXT NOT NULL,
    -- Friendly summary the approval gate displays.
    summary                   TEXT NOT NULL,
    -- Proposed name + slug for the eventual workflow row. The approve
    -- handler will use these on INSERT INTO workflows.
    proposed_name             TEXT NOT NULL,
    proposed_slug             TEXT NOT NULL,
    proposed_description      TEXT,
    -- The actual graph the synthesizer produced. Same shape as
    -- workflows.nodes / .edges so on approval we can copy them across.
    nodes                     JSONB NOT NULL DEFAULT '[]',
    edges                     JSONB NOT NULL DEFAULT '[]',
    -- Optional project this draft is scoped to.
    project_id                UUID REFERENCES projects(id) ON DELETE SET NULL,
    -- Synthesizer's own cost/duration estimates and gap report.
    estimated_cost_min_usd    NUMERIC(10,4),
    estimated_cost_max_usd    NUMERIC(10,4),
    estimated_duration_seconds INT,
    gap_report                JSONB NOT NULL DEFAULT '[]',
    -- Optional mock-execution result (set by Phase 2's tester stage).
    mock_execution_passed     BOOLEAN,
    mock_execution_output     JSONB,
    -- Status state machine.
    status                    TEXT NOT NULL DEFAULT 'pending_approval'
                              CHECK (status IN ('pending_approval','approved','edited','rejected','superseded')),
    rejection_reason          TEXT,
    -- When approved: the workflow row that was created from this draft.
    approved_workflow_id      UUID REFERENCES workflows(id) ON DELETE SET NULL,
    -- Bookkeeping
    created_by                TEXT NOT NULL DEFAULT 'synthesizer-agent',
    created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    approved_at               TIMESTAMPTZ,
    rejected_at               TIMESTAMPTZ
);

CREATE INDEX idx_workflow_candidates_status     ON workflow_candidates (status);
CREATE INDEX idx_workflow_candidates_project    ON workflow_candidates (project_id);
CREATE INDEX idx_workflow_candidates_created_at ON workflow_candidates (created_at DESC);
