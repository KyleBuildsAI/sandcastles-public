-- migrate-125-drawing-archive: soft-archive for drawings.
-- archived_at NULL   = active   (shown in the main Draw grid)
-- archived_at <time> = archived (hidden from the default list, fully
--                                recoverable via unarchive; never deleted).
-- Additive + idempotent - safe to re-run.
ALTER TABLE drawings ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ;

-- Partial index over the active set (the common query is "not archived").
CREATE INDEX IF NOT EXISTS idx_drawings_active
  ON drawings(updated_at DESC) WHERE archived_at IS NULL;
