-- SandCastles Migration 054 - DOWN.
ALTER TABLE model_registry DROP COLUMN IF EXISTS release_date;
