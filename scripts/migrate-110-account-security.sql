-- Migration 110: Account & Security
-- Adds the single-row security_config (2FA TOTP + Google OAuth SSO) and an
-- email column on user_profile. Single-user model (id = 1), matching the
-- existing approval_config / user_profile / user_location singletons.

ALTER TABLE user_profile ADD COLUMN IF NOT EXISTS email TEXT;

CREATE TABLE IF NOT EXISTS security_config (
  id                    INT PRIMARY KEY DEFAULT 1,

  -- Two-factor authentication (TOTP, RFC 6238)
  totp_secret           TEXT,                                  -- base32 shared secret (NULL = not enrolled)
  totp_enabled          BOOLEAN NOT NULL DEFAULT FALSE,        -- gates login once verified
  totp_pending          BOOLEAN NOT NULL DEFAULT FALSE,        -- enrolled but not yet verified
  recovery_codes        JSONB   NOT NULL DEFAULT '[]'::jsonb,  -- bcrypt hashes of one-time recovery codes

  -- Single sign-on via Google OAuth 2.0
  google_oauth_enabled  BOOLEAN NOT NULL DEFAULT FALSE,
  google_client_id      TEXT,
  google_client_secret  TEXT,                                  -- server-side only, never returned to the client
  google_allowed_emails JSONB   NOT NULL DEFAULT '[]'::jsonb,  -- allowlist of permitted Google account emails

  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT security_config_singleton CHECK (id = 1)
);

INSERT INTO security_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
