-- migrate-161-browser-stopped-status
-- Adds a 'stopped' status to browser_sessions so a user can stop a session
-- (tearing down its Chromium container, freeing usage) distinctly from an
-- 'error'. The status light reads: running=green, idle=yellow, stopped/error=red.
-- The old CHECK constraint only permitted idle/running/error, so an INSERT/UPDATE
-- to 'stopped' would have been rejected at the database.

ALTER TABLE public.browser_sessions
  DROP CONSTRAINT IF EXISTS browser_sessions_status_check;

ALTER TABLE public.browser_sessions
  ADD CONSTRAINT browser_sessions_status_check
  CHECK (status = ANY (ARRAY['idle'::text, 'running'::text, 'error'::text, 'stopped'::text]));
