-- SandCastles Migration 036: Bounded core_memory tier (Hermes Chapter 26.5)
-- Adds a STABLE function returning the total character size of every value
-- in core_memory, then a CHECK constraint capping the total at 2200 chars.
--
-- The constraint is created NOT VALID so the migration succeeds even if the
-- existing data already exceeds the cap. A separate validation step (run by
-- ops, not by this migration) calls VALIDATE CONSTRAINT after deciding what
-- to do with any oversized state - surface, do not silently truncate.
--
-- Single-table, no-scope shape - SandCastles is single-user. There is no
-- tier discriminator yet (see Prompt 2 hand-off in the project notes); a
-- future migration that introduces a unified memory table with tier+scope
-- columns will replace this constraint.

CREATE OR REPLACE FUNCTION sandcastles_core_memory_total_size()
RETURNS integer LANGUAGE sql STABLE AS $body$
  SELECT COALESCE(SUM(char_length(value)), 0)::integer FROM core_memory;
$body$;

ALTER TABLE core_memory
  DROP CONSTRAINT IF EXISTS core_memory_max_size;

ALTER TABLE core_memory
  ADD CONSTRAINT core_memory_max_size
  CHECK (sandcastles_core_memory_total_size() <= 2200)
  NOT VALID;

-- Pre-flight: surface (do not truncate) any current overshoot.
DO $body$
DECLARE
  cur integer;
BEGIN
  SELECT sandcastles_core_memory_total_size() INTO cur;
  IF cur > 2200 THEN
    RAISE NOTICE 'core_memory currently % chars, exceeds 2200 limit. CHECK is NOT VALID; consolidate before running ALTER TABLE core_memory VALIDATE CONSTRAINT core_memory_max_size.', cur;
  ELSE
    RAISE NOTICE 'core_memory currently % chars, within 2200 limit.', cur;
  END IF;
END
$body$;
