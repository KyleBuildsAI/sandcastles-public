-- SandCastles Migration 037: agentskills.io v1 alignment + conditional-activation columns
-- (Hermes Chapter 26.5)
--
-- Per A1+B1+C1+D1 decisions:
--   • Storage stays flat YAML; the v1 schema contract is enforced at the
--     field level. The DB column `name` continues to hold the Title-Case
--     display string for back-compat - DO NOT rename it in this migration.
--     A future cleanup prompt will rename `name` → `display_name_legacy`
--     and `slug` → `name`. (TODO: cleanup prompt.)
--   • The YAML field `name` maps to the existing DB column `slug`. Validator
--     enforces ^[a-z0-9]+(-[a-z0-9]+)*$ + length<=64 against `slug`.
--   • A new column `display_name` is added; backfilled from the existing
--     `name` column. YAML extension `metadata.sandcastles.display_name`
--     overrides the default (slug → "Title Cased Words").
--
-- All array columns default to NULL (semantically: empty constraint, no
-- filtering). The conditional-activation engine treats NULL identically to
-- an empty array.

ALTER TABLE skills
  ADD COLUMN IF NOT EXISTS display_name           text,
  ADD COLUMN IF NOT EXISTS license                text,
  ADD COLUMN IF NOT EXISTS compatibility          text,
  ADD COLUMN IF NOT EXISTS allowed_tools          text,
  ADD COLUMN IF NOT EXISTS requires_tools         text[],
  ADD COLUMN IF NOT EXISTS requires_toolsets      text[],
  ADD COLUMN IF NOT EXISTS fallback_for_tools     text[],
  ADD COLUMN IF NOT EXISTS fallback_for_toolsets  text[],
  ADD COLUMN IF NOT EXISTS requires_modes         text[],
  ADD COLUMN IF NOT EXISTS fallback_for_modes     text[],
  ADD COLUMN IF NOT EXISTS personal               boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS created_by             text,
  ADD COLUMN IF NOT EXISTS schema_version         text NOT NULL DEFAULT 'agentskills-v1';

-- Backfill display_name from the legacy `name` column on first run.
UPDATE skills SET display_name = name WHERE display_name IS NULL;

-- Spec rules. The slug column already enforces UNIQUE; here we add the
-- format + length constraints that make it agentskills.io v1 compliant.
ALTER TABLE skills
  DROP CONSTRAINT IF EXISTS skill_slug_format;
ALTER TABLE skills
  ADD CONSTRAINT skill_slug_format
  CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 64)
  NOT VALID;

ALTER TABLE skills
  DROP CONSTRAINT IF EXISTS skill_description_length;
ALTER TABLE skills
  ADD CONSTRAINT skill_description_length
  CHECK (length(description) BETWEEN 1 AND 1024)
  NOT VALID;

ALTER TABLE skills
  DROP CONSTRAINT IF EXISTS skill_compatibility_length;
ALTER TABLE skills
  ADD CONSTRAINT skill_compatibility_length
  CHECK (compatibility IS NULL OR length(compatibility) <= 500)
  NOT VALID;

-- GIN indexes for fast conditional-activation lookups.
CREATE INDEX IF NOT EXISTS idx_skills_requires_tools     ON skills USING GIN (requires_tools);
CREATE INDEX IF NOT EXISTS idx_skills_fallback_for_tools ON skills USING GIN (fallback_for_tools);
CREATE INDEX IF NOT EXISTS idx_skills_requires_modes     ON skills USING GIN (requires_modes);
CREATE INDEX IF NOT EXISTS idx_skills_fallback_for_modes ON skills USING GIN (fallback_for_modes);

-- Pre-flight: surface (do not auto-rename) any existing slug that violates
-- the v1 regex. Forces the migration script to handle them explicitly.
DO $body$
DECLARE
  bad_count integer;
  example  text;
BEGIN
  SELECT COUNT(*), MIN(slug) INTO bad_count, example
    FROM skills
    WHERE NOT (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(slug) <= 64);
  IF bad_count > 0 THEN
    RAISE NOTICE '% existing skill slug(s) violate the v1 regex (e.g. %). Run scripts/migrate-skills-to-agentskills-v1.ts to surface and fix; do NOT VALIDATE the constraints until the violations are resolved.', bad_count, example;
  ELSE
    RAISE NOTICE 'All existing skill slugs match the v1 regex.';
  END IF;
END
$body$;
