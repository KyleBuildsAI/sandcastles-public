-- SandCastles Migration 108 (DOWN) - removes the per-widget privileged grant.
ALTER TABLE widgets DROP COLUMN IF EXISTS privileged_approved;
