-- SandCastles Migration 010: Memory System
-- Adds facts, fact_relationships, projects, memory_summaries, core_memory tables.
-- Adds project_id to conversations and tasks.
-- Safe to run multiple times (idempotent).

-- Facts: extracted knowledge from conversations and tasks
CREATE TABLE IF NOT EXISTS facts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subject TEXT NOT NULL,
    predicate TEXT NOT NULL,
    object TEXT NOT NULL,
    confidence NUMERIC(3, 2) NOT NULL DEFAULT 0.80,
    source_task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
    source_conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
    project_id UUID,
    valid_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    valid_to TIMESTAMPTZ,
    superseded_by UUID REFERENCES facts(id),
    embedding vector(1536),
    search_vector tsvector,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_facts_subject ON facts(subject);
CREATE INDEX IF NOT EXISTS idx_facts_predicate ON facts(predicate);
CREATE INDEX IF NOT EXISTS idx_facts_valid ON facts(valid_from, valid_to);
CREATE INDEX IF NOT EXISTS idx_facts_project ON facts(project_id);
CREATE INDEX IF NOT EXISTS idx_facts_search ON facts USING gin(search_vector);
CREATE INDEX IF NOT EXISTS idx_facts_source_task ON facts(source_task_id);

-- Fact relationships: knowledge graph edges
CREATE TABLE IF NOT EXISTS fact_relationships (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    fact_id_a UUID NOT NULL REFERENCES facts(id) ON DELETE CASCADE,
    relationship_type TEXT NOT NULL,
    fact_id_b UUID NOT NULL REFERENCES facts(id) ON DELETE CASCADE,
    confidence NUMERIC(3, 2) NOT NULL DEFAULT 0.80,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_fact_rels_a ON fact_relationships(fact_id_a);
CREATE INDEX IF NOT EXISTS idx_fact_rels_b ON fact_relationships(fact_id_b);
CREATE INDEX IF NOT EXISTS idx_fact_rels_type ON fact_relationships(relationship_type);

-- Projects: multi-project context isolation
CREATE TABLE IF NOT EXISTS projects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL UNIQUE,
    slug TEXT NOT NULL UNIQUE,
    description TEXT,
    memory_scope TEXT NOT NULL DEFAULT 'isolated'
        CHECK (memory_scope IN ('isolated', 'shared')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_projects_slug ON projects(slug);

-- Add project_id to conversations and tasks
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS project_id UUID REFERENCES projects(id);
CREATE INDEX IF NOT EXISTS idx_conversations_project ON conversations(project_id);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);

-- Memory summaries: compressed conversation history
CREATE TABLE IF NOT EXISTS memory_summaries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    summary TEXT NOT NULL,
    messages_summarized INTEGER NOT NULL,
    message_range_start TIMESTAMPTZ NOT NULL,
    message_range_end TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_memory_summaries_conversation ON memory_summaries(conversation_id);

-- Core memory: persistent user preferences and system facts
CREATE TABLE IF NOT EXISTS core_memory (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    key TEXT NOT NULL UNIQUE,
    value TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'preference',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
