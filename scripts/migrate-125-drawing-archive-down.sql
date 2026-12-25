-- Revert migrate-125-drawing-archive.
DROP INDEX IF EXISTS idx_drawings_active;
ALTER TABLE drawings DROP COLUMN IF EXISTS archived_at;
