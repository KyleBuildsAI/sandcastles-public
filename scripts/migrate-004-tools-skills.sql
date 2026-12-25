-- SandCastles Migration 004: Tools, Skills, Embeddings
-- Adds tools, tool_permissions, tool_executions, skills tables.
-- Adds embedding and search_vector columns to tasks.
-- Safe to run multiple times (idempotent).

-- Tools table
CREATE TABLE IF NOT EXISTS tools (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL,
    handler TEXT NOT NULL,
    config JSONB DEFAULT '{}'::jsonb,
    enabled BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Tool permissions
CREATE TABLE IF NOT EXISTS tool_permissions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    assistant_id UUID NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
    tool_id UUID NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
    allowed BOOLEAN NOT NULL DEFAULT true,
    scope JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE(assistant_id, tool_id)
);

CREATE INDEX IF NOT EXISTS idx_tool_permissions_assistant ON tool_permissions(assistant_id);

-- Tool executions
CREATE TABLE IF NOT EXISTS tool_executions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subtask_id UUID REFERENCES subtasks(id) ON DELETE SET NULL,
    task_id UUID REFERENCES tasks(id) ON DELETE SET NULL,
    tool_name TEXT NOT NULL,
    input JSONB NOT NULL,
    output TEXT,
    error TEXT,
    duration_ms INTEGER,
    status TEXT NOT NULL DEFAULT 'running'
        CHECK (status IN ('running', 'completed', 'failed', 'timeout')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tool_executions_task ON tool_executions(task_id);
CREATE INDEX IF NOT EXISTS idx_tool_executions_subtask ON tool_executions(subtask_id);

-- Skills table
CREATE TABLE IF NOT EXISTS skills (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL UNIQUE,
    slug TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL,
    category TEXT,
    instructions TEXT NOT NULL,
    required_tools TEXT[] DEFAULT '{}',
    model_tier TEXT DEFAULT 'any',
    examples JSONB DEFAULT '[]'::jsonb,
    version INTEGER NOT NULL DEFAULT 1,
    file_path TEXT,
    embedding vector(1536),
    search_vector tsvector,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_skills_slug ON skills(slug);
CREATE INDEX IF NOT EXISTS idx_skills_category ON skills(category);
CREATE INDEX IF NOT EXISTS idx_skills_search ON skills USING gin(search_vector);

-- Add embedding columns to tasks
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS embedding vector(1536);
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS search_vector tsvector;

CREATE INDEX IF NOT EXISTS idx_tasks_search ON tasks USING gin(search_vector);

-- Seed default tools
INSERT INTO tools (name, description, handler) VALUES
    ('code_execute', 'Execute Python, JavaScript, or Bash code in an isolated sandbox container', 'code-execute')
ON CONFLICT (name) DO NOTHING;

INSERT INTO tools (name, description, handler) VALUES
    ('file_read', 'Read a file from the workspace directory', 'file-ops')
ON CONFLICT (name) DO NOTHING;

INSERT INTO tools (name, description, handler) VALUES
    ('file_write', 'Create or overwrite a file in the workspace directory', 'file-ops')
ON CONFLICT (name) DO NOTHING;

INSERT INTO tools (name, description, handler) VALUES
    ('file_list', 'List files and directories in the workspace', 'file-ops')
ON CONFLICT (name) DO NOTHING;

INSERT INTO tools (name, description, handler) VALUES
    ('web_fetch', 'Fetch the content of a URL (HTML, JSON, or plain text)', 'web-fetch')
ON CONFLICT (name) DO NOTHING;

-- Seed default tool permissions
-- All assistants get file_read, file_list, web_fetch
INSERT INTO tool_permissions (assistant_id, tool_id, allowed)
SELECT a.id, t.id, true
FROM assistants a CROSS JOIN tools t
WHERE t.name IN ('file_read', 'file_list', 'web_fetch')
ON CONFLICT (assistant_id, tool_id) DO NOTHING;

-- Only Coder gets code_execute
INSERT INTO tool_permissions (assistant_id, tool_id, allowed)
SELECT a.id, t.id, true
FROM assistants a CROSS JOIN tools t
WHERE a.slug = 'coder' AND t.name = 'code_execute'
ON CONFLICT (assistant_id, tool_id) DO NOTHING;

-- All assistants get file_write
INSERT INTO tool_permissions (assistant_id, tool_id, allowed)
SELECT a.id, t.id, true
FROM assistants a CROSS JOIN tools t
WHERE t.name = 'file_write'
ON CONFLICT (assistant_id, tool_id) DO NOTHING;
