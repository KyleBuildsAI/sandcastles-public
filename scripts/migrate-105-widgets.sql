-- SandCastles Migration 105: Widgets primitive (Tier A/B)
-- A Widget is an AI-authored mini-app: a sandboxed UI + Postgres-backed state
-- + capability bindings, invokable from any interface. It is a top-level
-- primitive alongside Projects, Workflows, Skills, and Assistants.
--
-- A deployed widget ALSO registers a row in `tools` (handler 'widget:<slug>')
-- so the existing Tool Registry can invoke it. That seeding happens in code at
-- create/enable time (services/api/src/routes/widgets.ts), NOT here, because a
-- widget's slug is not known at migration-author time. This migration owns only
-- the widget storage tables.

CREATE TABLE IF NOT EXISTS widgets (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name        VARCHAR(128) NOT NULL,
    slug        VARCHAR(128) NOT NULL UNIQUE,
    description TEXT,
    tier        CHAR(1) NOT NULL DEFAULT 'A' CHECK (tier IN ('A','B')),
    ui_html     TEXT NOT NULL DEFAULT '',
    manifest    JSONB NOT NULL DEFAULT '{}'::jsonb,
    state       JSONB NOT NULL DEFAULT '{}'::jsonb,
    project_id  UUID REFERENCES projects(id) ON DELETE SET NULL,
    enabled     BOOLEAN NOT NULL DEFAULT true,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_widgets_slug ON widgets(slug);
CREATE INDEX IF NOT EXISTS idx_widgets_project ON widgets(project_id);

-- Junction: which widgets are bound to which projects. Mirrors
-- assistant_mcp_servers (composite PK, dual FK ON DELETE CASCADE). This is the
-- authoritative many-to-many binding; widgets.project_id above is an optional
-- single "home project" pointer (nullable, SET NULL on project delete so a
-- shared widget survives) and does not contradict this table.
CREATE TABLE IF NOT EXISTS project_widgets (
    project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    widget_id   UUID NOT NULL REFERENCES widgets(id) ON DELETE CASCADE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (project_id, widget_id)
);
