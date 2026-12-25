-- SandCastles Migration 059: model_registry.favorited.
--
-- Boolean per-row flag. When TRUE the model floats to the top of
-- every selector across the harness (chat header model picker,
-- Draw / Schedules / Workflows AI Generate dialogs, Agents Run
-- dialog) and renders with a star badge. Server-side state so it
-- syncs across browsers / devices without per-user complications.
--
-- Default is FALSE so existing rows are unchanged.

ALTER TABLE model_registry
  ADD COLUMN IF NOT EXISTS favorited BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_model_registry_favorited
  ON model_registry(favorited) WHERE favorited = TRUE;
