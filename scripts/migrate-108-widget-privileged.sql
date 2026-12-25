-- SandCastles Migration 108: per-widget privileged capability grant (Phase 5).
-- Stores the array of PRIVILEGED tool names (see lib/widgets/capabilities.ts) a
-- human explicitly approved for this widget. Empty by default, so existing
-- widgets keep using only their SAFE capabilities. Privileged tools the widget
-- declares but that are not in this array are inert at invoke time.

ALTER TABLE widgets ADD COLUMN IF NOT EXISTS privileged_approved JSONB NOT NULL DEFAULT '[]'::jsonb;
