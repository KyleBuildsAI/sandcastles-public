-- Migration 013: A/B Testing Framework
-- Phase 5c: Experiments and experiment assignments

-- 1. experiments: A/B test definitions
CREATE TABLE IF NOT EXISTS experiments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    description TEXT,
    experiment_type TEXT NOT NULL CHECK (experiment_type IN ('routing', 'prompt', 'skill')),
    target TEXT NOT NULL,
    variant_a JSONB NOT NULL,
    variant_b JSONB NOT NULL,
    traffic_split NUMERIC(3, 2) NOT NULL DEFAULT 0.20,
    min_samples INTEGER NOT NULL DEFAULT 20,
    status TEXT NOT NULL DEFAULT 'running'
        CHECK (status IN ('running', 'paused', 'completed', 'promoted', 'reverted')),
    results JSONB,
    winner TEXT CHECK (winner IN ('a', 'b', null)),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_experiments_status ON experiments(status);
CREATE INDEX IF NOT EXISTS idx_experiments_type ON experiments(experiment_type);

-- 2. experiment_assignments: per-task variant assignments
CREATE TABLE IF NOT EXISTS experiment_assignments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    experiment_id UUID NOT NULL REFERENCES experiments(id) ON DELETE CASCADE,
    task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    variant TEXT NOT NULL CHECK (variant IN ('a', 'b')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_exp_assignments_experiment ON experiment_assignments(experiment_id);
CREATE INDEX IF NOT EXISTS idx_exp_assignments_task ON experiment_assignments(task_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_exp_assignments_unique ON experiment_assignments(experiment_id, task_id);
