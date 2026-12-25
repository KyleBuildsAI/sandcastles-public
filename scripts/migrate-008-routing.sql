-- SandCastles Migration 008: Routing and Cost Tracking
-- Adds model_registry, routing_rules, cost_log tables.
-- Adds routing_tier to assistants.
-- Safe to run multiple times (idempotent).

-- Model registry
CREATE TABLE IF NOT EXISTS model_registry (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL UNIQUE,
    provider TEXT NOT NULL,
    litellm_model TEXT NOT NULL,
    tier TEXT NOT NULL CHECK (tier IN ('fast', 'balanced', 'frontier')),
    capabilities TEXT[] DEFAULT '{}',
    context_window INTEGER NOT NULL DEFAULT 200000,
    input_cost_per_million NUMERIC(10, 4) NOT NULL,
    output_cost_per_million NUMERIC(10, 4) NOT NULL,
    max_tokens INTEGER NOT NULL DEFAULT 8192,
    latency_tier TEXT NOT NULL DEFAULT 'medium' CHECK (latency_tier IN ('fast', 'medium', 'slow')),
    fallback TEXT,
    enabled BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_model_registry_tier ON model_registry(tier);
CREATE INDEX IF NOT EXISTS idx_model_registry_name ON model_registry(name);

INSERT INTO model_registry (name, provider, litellm_model, tier, capabilities, context_window, input_cost_per_million, output_cost_per_million, max_tokens, latency_tier, fallback)
VALUES
    ('claude-haiku', 'anthropic', 'claude-haiku', 'fast',
     ARRAY['text', 'code', 'function_calling'], 200000, 0.80, 4.00, 8192, 'fast', 'claude-sonnet'),

    ('claude-sonnet', 'anthropic', 'claude-sonnet', 'balanced',
     ARRAY['text', 'code', 'reasoning', 'function_calling', 'vision'], 200000, 3.00, 15.00, 8192, 'medium', 'claude-sonnet-4-6'),

    ('claude-opus', 'anthropic', 'claude-opus', 'frontier',
     ARRAY['text', 'code', 'reasoning', 'function_calling', 'vision', 'deep_analysis'], 200000, 15.00, 75.00, 8192, 'slow', 'claude-sonnet'),

    ('claude-sonnet-4-6', 'anthropic', 'claude-sonnet-4-6', 'balanced',
     ARRAY['text', 'code', 'reasoning', 'function_calling', 'vision'], 200000, 3.00, 15.00, 8192, 'medium', 'claude-sonnet'),

    ('claude-opus-4-6', 'anthropic', 'claude-opus-4-6', 'frontier',
     ARRAY['text', 'code', 'reasoning', 'function_calling', 'vision', 'deep_analysis'], 200000, 15.00, 75.00, 8192, 'slow', 'claude-sonnet-4-6')
ON CONFLICT (name) DO NOTHING;

-- Routing rules
CREATE TABLE IF NOT EXISTS routing_rules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL UNIQUE,
    description TEXT,
    priority INTEGER NOT NULL DEFAULT 100,
    condition JSONB NOT NULL,
    action JSONB NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_routing_rules_priority ON routing_rules(priority);

INSERT INTO routing_rules (name, description, priority, condition, action) VALUES
    ('orchestrator-planning', 'Use frontier model for orchestrator planning',
     10,
     '{"context": "orchestrator"}',
     '{"model": "claude-opus", "reason": "Planning requires frontier-tier reasoning"}'
    ),
    ('short-input-fast', 'Use fast model for short simple inputs',
     50,
     '{"max_input_tokens": 100, "assistant_tier": "fast"}',
     '{"tier": "fast", "reason": "Short input, fast tier requested"}'
    ),
    ('coding-balanced', 'Use balanced model for coding tasks',
     60,
     '{"capabilities_required": ["code"], "assistant_tier": "balanced"}',
     '{"tier": "balanced", "reason": "Coding requires balanced or better"}'
    ),
    ('default-by-tier', 'Fall back to assistant preferred tier',
     1000,
     '{"always": true}',
     '{"use_assistant_tier": true, "reason": "Default: use assistant routing tier"}'
    )
ON CONFLICT (name) DO NOTHING;

-- Cost log
CREATE TABLE IF NOT EXISTS cost_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
    subtask_id UUID REFERENCES subtasks(id) ON DELETE SET NULL,
    model_name TEXT NOT NULL,
    model_provider TEXT,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cost_usd NUMERIC(10, 6) NOT NULL,
    latency_ms INTEGER,
    context TEXT,
    fallback_from TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cost_log_created ON cost_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cost_log_model ON cost_log(model_name);
CREATE INDEX IF NOT EXISTS idx_cost_log_task ON cost_log(task_id);

-- Add routing_tier to assistants
ALTER TABLE assistants ADD COLUMN IF NOT EXISTS routing_tier TEXT DEFAULT 'balanced'
    CHECK (routing_tier IN ('fast', 'balanced', 'frontier'));

UPDATE assistants SET routing_tier = 'balanced' WHERE slug IN ('general', 'coder', 'researcher');
UPDATE assistants SET routing_tier = 'fast' WHERE slug IN ('writer', 'concierge');
