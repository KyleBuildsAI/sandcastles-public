-- SandCastles Migration 059 - DOWN.
DROP INDEX IF EXISTS idx_model_registry_favorited;
ALTER TABLE model_registry DROP COLUMN IF EXISTS favorited;
