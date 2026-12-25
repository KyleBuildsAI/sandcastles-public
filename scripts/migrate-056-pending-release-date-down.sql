-- SandCastles Migration 056 - DOWN.
ALTER TABLE pending_models DROP COLUMN IF EXISTS proposed_release_date;
