-- Migration 012: AutoSkill tables
-- Phase 5b: Prompt pattern detection and skill candidate generation

-- 1. prompt_patterns: detected recurring prompt patterns
CREATE TABLE IF NOT EXISTS prompt_patterns (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    task_ids UUID[] NOT NULL,
    centroid_embedding vector(1536),
    pattern_description TEXT,
    task_count INTEGER NOT NULL DEFAULT 2,
    status TEXT NOT NULL DEFAULT 'detected'
        CHECK (status IN ('detected', 'generating', 'testing', 'validated', 'presented', 'approved', 'rejected', 'dismissed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_prompt_patterns_status ON prompt_patterns(status);
CREATE INDEX IF NOT EXISTS idx_prompt_patterns_created ON prompt_patterns(created_at DESC);

-- 2. skill_candidates: generated skill definitions awaiting review
CREATE TABLE IF NOT EXISTS skill_candidates (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    pattern_id UUID NOT NULL REFERENCES prompt_patterns(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    description TEXT NOT NULL,
    category TEXT,
    instructions TEXT NOT NULL,
    required_tools TEXT[] DEFAULT '{}',
    model_tier TEXT DEFAULT 'any',
    examples JSONB DEFAULT '[]'::jsonb,
    yaml_content TEXT NOT NULL,
    test_results JSONB DEFAULT '[]'::jsonb,
    test_passed BOOLEAN,
    status TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft', 'testing', 'validated', 'pending_review', 'approved', 'rejected')),
    rejection_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_skill_candidates_status ON skill_candidates(status);
CREATE INDEX IF NOT EXISTS idx_skill_candidates_pattern ON skill_candidates(pattern_id);
