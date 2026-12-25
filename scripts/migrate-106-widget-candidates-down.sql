-- SandCastles Migration 106 (DOWN) - reverses the widget_candidates table.
-- The widget_synthesize tool row + grants are runtime data (migrate-074 idiom,
-- like the workspace tools), not owned by this migration; they are left in place
-- and disabled separately if needed. Only the candidates table is dropped here.

DROP INDEX IF EXISTS idx_widget_candidates_slug;
DROP INDEX IF EXISTS idx_widget_candidates_status;
DROP TABLE IF EXISTS widget_candidates;
