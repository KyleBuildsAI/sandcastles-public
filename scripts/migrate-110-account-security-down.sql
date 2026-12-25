-- Down migration for 110: Account & Security
DROP TABLE IF EXISTS security_config;
ALTER TABLE user_profile DROP COLUMN IF EXISTS email;
