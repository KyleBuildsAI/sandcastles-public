-- Down migration for 128: remove the per-project folder color column.
ALTER TABLE projects DROP COLUMN IF EXISTS color;
