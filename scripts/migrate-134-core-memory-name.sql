-- 134: rename the core-memory identity key user_name -> name (the Memory page
-- shows the raw key, and "name" reads cleaner than "user_name"). Idempotent and
-- a no-op where the key doesn't exist or "name" is already taken.
UPDATE core_memory
SET key = 'name'
WHERE key = 'user_name'
  AND NOT EXISTS (SELECT 1 FROM core_memory WHERE key = 'name');
