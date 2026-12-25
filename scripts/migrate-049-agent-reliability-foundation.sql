-- SandCastles Migration 049: Agent Reliability Hardening - Foundation
--
-- Phase A of v1.4.0 agent-reliability-hardening. Three changes:
--
--   1. lifecycle_phase enum gains 'blocked' (resumable distinct from 'failed')
--   2. tasks.status CHECK gains 'blocked'
--   3. agent.tools[] sweep: strip 'web_search' and 'shell_exec' (neither is
--      implemented in services/api/src/lib/tools/registry.ts as of HEAD).
--      Listed agents will request denied tools; the resulting denial loop
--      caused 4 of 5 failed runs in the 30-day window. See
--      the design notes for the failure analysis
--      and the backlog for the deferred web_search / shell_exec
--      implementations.
--
-- Idempotent. Safe to re-run. The agent.tools[] sweep uses array_remove,
-- which is a no-op when the value isn't present.

BEGIN;

-- 1. Add 'blocked' to lifecycle_phase enum (Postgres allows ADD VALUE
--    inside a transaction since 12; ours is 17).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum
    WHERE enumtypid = 'lifecycle_phase'::regtype
      AND enumlabel = 'blocked'
  ) THEN
    ALTER TYPE lifecycle_phase ADD VALUE 'blocked';
  END IF;
END$$;

-- 2. Add 'blocked' to tasks.status CHECK constraint.
--    Postgres CHECK constraints can't be modified in place; drop + add.
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_status_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_status_check
  CHECK (status IN (
    'received', 'planning', 'queued', 'executing', 'awaiting_input',
    'reviewing', 'completed', 'failed', 'cancelled', 'blocked'
  ));

-- 3. Strip unimplemented tools from agent.tools[].
--    web_search: not in registry.ts. Caused denial loops in 4/5 failed
--                runs (3a2cce, 38998384, a5638f3b, 4b36bd69).
--    shell_exec: not in registry.ts. Discovered during the same sweep.
UPDATE agents
   SET tools = array_remove(array_remove(tools, 'web_search'), 'shell_exec')
 WHERE 'web_search' = ANY(tools)
    OR 'shell_exec' = ANY(tools);

COMMIT;
