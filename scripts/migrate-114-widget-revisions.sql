-- Phase 3a: widget revisions.
--
-- A "revise" creates a widget_candidates row seeded from an existing widget; it
-- runs the same self-test and flows through the same approval gate. On approval
-- it OVERWRITES the parent widget in place (preserving slug + the seeded
-- widget_<slug> tool identity) and bumps widgets.version, instead of inserting a
-- new widgets row. "create" candidates keep today's behavior exactly.
--
--   * widget_candidates.parent_widget_id : the widget a revision targets (NULL for create).
--   * widget_candidates.kind             : 'create' (default) or 'revise'.
--   * widgets.version                    : starts at 1, +1 per approved revision.

ALTER TABLE widget_candidates
    ADD COLUMN IF NOT EXISTS parent_widget_id UUID REFERENCES widgets(id) ON DELETE CASCADE;

ALTER TABLE widget_candidates
    ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'create' CHECK (kind IN ('create','revise'));

ALTER TABLE widgets
    ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;
