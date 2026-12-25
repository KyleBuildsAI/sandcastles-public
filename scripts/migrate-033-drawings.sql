-- SandCastles Migration 033: Excalidraw drawings
-- Stores Excalidraw scene state (elements + appState + files) as JSON.

CREATE TABLE IF NOT EXISTS drawings (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name         VARCHAR(128) NOT NULL,
    slug         VARCHAR(128) NOT NULL UNIQUE,
    description  TEXT,
    elements     JSONB NOT NULL DEFAULT '[]'::jsonb,
    app_state    JSONB NOT NULL DEFAULT '{}'::jsonb,
    files        JSONB NOT NULL DEFAULT '{}'::jsonb,
    thumbnail    TEXT,
    project_id   UUID,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_drawings_slug ON drawings(slug);
CREATE INDEX IF NOT EXISTS idx_drawings_updated_at ON drawings(updated_at DESC);
