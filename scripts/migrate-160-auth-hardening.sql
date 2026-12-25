-- migrate-160-auth-hardening: admin password + API keys.
--
-- 1. security_config.admin_password_hash: bcrypt hash of the single admin
--    user's password. When set, dashboard/API login requires the password
--    (the numeric PIN remains for tier-3 approvals only). Can also be
--    supplied via the ADMIN_PASSWORD_HASH env var, which wins over the DB.
-- 2. api_keys: programmatic/agent access tokens. Only the sha256 of the key
--    is stored; the plaintext (sck_<hex>) is shown exactly once at creation.

ALTER TABLE security_config ADD COLUMN IF NOT EXISTS admin_password_hash TEXT;

CREATE TABLE IF NOT EXISTS api_keys (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name          TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,          -- sha256 hex of the full key
  key_prefix    TEXT NOT NULL,                 -- first 12 chars, for display
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at  TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys (key_hash) WHERE revoked_at IS NULL;
