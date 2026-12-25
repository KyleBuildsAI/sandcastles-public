-- Rollback for migrate-160-auth-hardening.
ALTER TABLE security_config DROP COLUMN IF EXISTS admin_password_hash;
DROP TABLE IF EXISTS api_keys;
