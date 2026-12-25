-- SandCastles Migration 128: Per-project folder color.
-- Lets a user tint a project's folder in the Projects grid by picking from a
-- swatch popover. NULL = the default accent color. Stored as a #RRGGBB hex
-- string (validated in the API before write).
ALTER TABLE projects ADD COLUMN IF NOT EXISTS color TEXT;
