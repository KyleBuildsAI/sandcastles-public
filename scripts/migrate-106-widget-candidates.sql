-- SandCastles Migration 106: Widget Synthesizer candidates (Phase 2).
-- Mirrors skill_candidates (migrate-012) for the widget primitive. An
-- AI-authored widget lands here as a pending candidate; on approval it
-- materializes into a `widgets` row + a seeded widget_<slug> tool (Phase 1),
-- see lib/widgets/synthesizer.ts approveWidgetCandidate. Prompt-driven, so
-- there is no pattern_id FK (source_prompt replaces it).

CREATE TABLE IF NOT EXISTS widget_candidates (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name          TEXT NOT NULL,
    slug          TEXT NOT NULL,
    description   TEXT,
    tier          CHAR(1) NOT NULL DEFAULT 'A' CHECK (tier IN ('A','B')),
    ui_html       TEXT NOT NULL DEFAULT '',
    manifest      JSONB NOT NULL DEFAULT '{}'::jsonb,
    initial_state JSONB NOT NULL DEFAULT '{}'::jsonb,
    source_prompt TEXT,
    test_results  JSONB DEFAULT '[]'::jsonb,
    test_passed   BOOLEAN,
    status        TEXT NOT NULL DEFAULT 'draft'
        CHECK (status IN ('draft','testing','validated','pending_review','approved','rejected')),
    rejection_reason TEXT,
    materialized_widget_id UUID REFERENCES widgets(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_widget_candidates_status ON widget_candidates(status);
CREATE INDEX IF NOT EXISTS idx_widget_candidates_slug ON widget_candidates(slug);

-- Register the widget_synthesize tool so Sandy can author widgets from chat.
-- Unlike the internal synthesizer-draft tools, this one is user-facing: it must
-- appear in getToolDefinitions, so it needs a tools row + grant. The handler
-- 'registry:widget_synthesize' routes through dispatchTool (NOT the widget:
-- invoker), see lib/tools/registry.ts. migrate-074 idiom.
INSERT INTO tools (name, description, handler, enabled) VALUES
  ('widget_synthesize',
   'Author a new Tier A widget (a sandboxed mini-app UI + Postgres state) from a natural-language request. Generates and self-tests a candidate; the user must approve it on the Widgets page before it goes live.',
   'registry:widget_synthesize', true)
ON CONFLICT (name) DO UPDATE SET
  description = EXCLUDED.description,
  handler = EXCLUDED.handler,
  enabled = true;

INSERT INTO tool_permissions (assistant_id, tool_id, allowed)
SELECT a.id, t.id, true
  FROM assistants a CROSS JOIN tools t
 WHERE t.name = 'widget_synthesize'
   AND NOT EXISTS (
     SELECT 1 FROM tool_permissions tp
      WHERE tp.assistant_id = a.id AND tp.tool_id = t.id
   );
