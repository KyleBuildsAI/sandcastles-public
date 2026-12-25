-- SandCastles Migration 039: external read-only skill directories
-- (Hermes Chapter 26.5, Prompt 6 of 7)
--
-- Adds is_external + source_path to skills. Existing rows backfill from
-- file_path (which already holds the canonical path). Index on is_external
-- so the read-only guard / dashboard filter can run without a full scan.

ALTER TABLE skills
  ADD COLUMN IF NOT EXISTS is_external boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS source_path text;

UPDATE skills SET source_path = file_path WHERE source_path IS NULL;

CREATE INDEX IF NOT EXISTS idx_skills_is_external ON skills(is_external);
