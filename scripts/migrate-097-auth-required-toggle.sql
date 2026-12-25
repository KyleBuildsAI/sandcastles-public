-- 097: optional-PIN toggle.
-- Adds a runtime flag to make the login PIN optional. Defaults to TRUE
-- (auth required) so existing installs are unchanged and stay locked.
-- When set FALSE, authMiddleware + the voice WS gateways bypass the token
-- check and the dashboard skips the login screen.
ALTER TABLE security_config
  ADD COLUMN IF NOT EXISTS auth_required boolean NOT NULL DEFAULT true;
