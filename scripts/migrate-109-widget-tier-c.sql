-- SandCastles Migration 109: allow Tier C (interactive) widgets.
-- Tier C widgets serve their own HTML/JS at /v1/widgets/c/<slug> and render in a
-- scripts-enabled sandboxed iframe (vs Tier A's sandbox="" static srcDoc). This
-- only widens the tier CHECK on both widget tables; no new columns are needed
-- (the interactive page is the existing ui_html, scripts allowed).

ALTER TABLE widgets DROP CONSTRAINT IF EXISTS widgets_tier_check;
ALTER TABLE widgets ADD CONSTRAINT widgets_tier_check CHECK (tier IN ('A','B','C'));

ALTER TABLE widget_candidates DROP CONSTRAINT IF EXISTS widget_candidates_tier_check;
ALTER TABLE widget_candidates ADD CONSTRAINT widget_candidates_tier_check CHECK (tier IN ('A','B','C'));
