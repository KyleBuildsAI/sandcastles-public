DELETE FROM tool_permissions
 WHERE tool_id IN (SELECT id FROM tools WHERE name IN ('get_current_datetime', 'get_user_location'));
DELETE FROM tools WHERE name IN ('get_current_datetime', 'get_user_location');

DROP TABLE IF EXISTS user_location;

ALTER TABLE user_profile
    DROP COLUMN IF EXISTS context_inject_datetime,
    DROP COLUMN IF EXISTS context_inject_location,
    DROP COLUMN IF EXISTS context_verbosity;
