-- Migration 111: revocable sessions.
-- session_epoch is a unix-seconds watermark; any JWT whose iat is older than it
-- is rejected by verifyToken. Bumping it (logout-all, PIN change, 2FA change)
-- instantly invalidates every outstanding token. Default 0 => no existing
-- token is invalidated on rollout.
ALTER TABLE security_config ADD COLUMN IF NOT EXISTS session_epoch BIGINT NOT NULL DEFAULT 0;
