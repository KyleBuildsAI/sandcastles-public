-- Migration 077 - Multi-Agents
--
-- Fixed-topology multi-role agent runs (2-agent or 3-agent).
-- Sits alongside agent_runs / workflow_runs; does not modify either.
--
-- Two tiers:
--   two_agent   - Orchestrator <-> Builder
--   three_agent - Orchestrator <-> Planner <-> Builder
--
-- Duration cap mirrors agent_runs.max_duration_seconds (5 min - 4 hr).
-- Status transitions: running → verifying → revising? → complete | failed | blocked.

CREATE TABLE multi_agent_runs (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id      UUID REFERENCES conversations(id) ON DELETE SET NULL,
    tier                 TEXT NOT NULL CHECK (tier IN ('two_agent', 'three_agent')),
    orchestrator_model   TEXT NOT NULL,
    planner_model        TEXT,
    builder_model        TEXT NOT NULL,
    status               TEXT NOT NULL DEFAULT 'running'
                         CHECK (status IN ('running','verifying','revising','complete','blocked','failed')),
    revision_count       INT NOT NULL DEFAULT 0,
    max_duration_seconds INT NOT NULL DEFAULT 1800
                         CHECK (max_duration_seconds BETWEEN 300 AND 14400),
    user_prompt          TEXT NOT NULL,
    final_output         TEXT,
    error                TEXT,
    started_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at         TIMESTAMPTZ,
    -- Tier ⇄ planner_model coherence: planner_model required iff three_agent.
    CONSTRAINT planner_model_matches_tier CHECK (
        (tier = 'two_agent'   AND planner_model IS NULL) OR
        (tier = 'three_agent' AND planner_model IS NOT NULL)
    )
);

CREATE INDEX idx_multi_agent_runs_conversation ON multi_agent_runs (conversation_id);
CREATE INDEX idx_multi_agent_runs_status       ON multi_agent_runs (status);
CREATE INDEX idx_multi_agent_runs_started_at   ON multi_agent_runs (started_at DESC);

CREATE TABLE multi_agent_messages (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id      UUID NOT NULL REFERENCES multi_agent_runs(id) ON DELETE CASCADE,
    role        TEXT NOT NULL CHECK (role IN ('orchestrator', 'planner', 'builder')),
    direction   TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
    content     TEXT NOT NULL,
    model_used  TEXT NOT NULL,
    cost_usd    NUMERIC(10,6) NOT NULL DEFAULT 0,
    tokens_in   INT NOT NULL DEFAULT 0,
    tokens_out  INT NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_multi_agent_messages_run_id     ON multi_agent_messages (run_id, created_at);
CREATE INDEX idx_multi_agent_messages_created_at ON multi_agent_messages (created_at DESC);
