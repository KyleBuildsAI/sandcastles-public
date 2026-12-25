-- SandCastles Migration 105 (DOWN) - reverses the Widgets primitive.
--
-- Drop order matches the dependency graph:
--   project_widgets  references widgets and projects (drop first)
--   widgets          references projects (drop after the junction)
--   indexes          dropped explicitly before their table for clarity
--
-- All DROPs are idempotent (IF EXISTS) so a half-applied UP can still be
-- rolled back without manual cleanup. The `tools` rows seeded for widgets
-- (handler 'widget:<slug>') are runtime data, not owned by this migration;
-- they are soft-disabled by the API on widget delete and are not removed here.

DROP INDEX IF EXISTS idx_widgets_project;
DROP INDEX IF EXISTS idx_widgets_slug;
DROP TABLE IF EXISTS project_widgets;
DROP TABLE IF EXISTS widgets;
