-- Down for 134: restore the core-memory identity key name -> user_name.
UPDATE core_memory
SET key = 'user_name'
WHERE key = 'name' AND category = 'identity'
  AND NOT EXISTS (SELECT 1 FROM core_memory WHERE key = 'user_name');
