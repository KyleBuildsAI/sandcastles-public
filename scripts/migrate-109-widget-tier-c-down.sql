-- SandCastles Migration 109 (DOWN) - restores the A/B-only tier CHECK.
-- Fails if any Tier C widgets still exist; remove them before rolling back.
ALTER TABLE widgets DROP CONSTRAINT IF EXISTS widgets_tier_check;
ALTER TABLE widgets ADD CONSTRAINT widgets_tier_check CHECK (tier IN ('A','B'));

ALTER TABLE widget_candidates DROP CONSTRAINT IF EXISTS widget_candidates_tier_check;
ALTER TABLE widget_candidates ADD CONSTRAINT widget_candidates_tier_check CHECK (tier IN ('A','B'));
