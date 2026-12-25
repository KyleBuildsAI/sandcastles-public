-- SandCastles Migration 066: per-recommendation risk level.
--
-- Bulk-apply needs a way for the operator to skip risky changes when
-- clicking "Apply All Pending". Severity already captures user-facing
-- urgency (info/warn/critical), but that is not the same as the cost of
-- a wrong apply. A "critical" performance recommendation might be
-- low-risk to apply; an "info" recommendation that flips a tool default
-- might be high-risk.
--
-- risk_level values:
--   low     - safe to bulk-apply (e.g. cost-tracking tags, observability)
--   medium  - default, included in bulk-apply unless operator opts out
--   high    - destructive / behavior-changing; bulk-apply must opt in
--
-- Rows that existed before this migration default to 'medium' so the
-- legacy ones land in the safe-but-not-destructive bucket.

ALTER TABLE meta_harness_changes
  ADD COLUMN IF NOT EXISTS risk_level TEXT NOT NULL DEFAULT 'medium'
    CHECK (risk_level IN ('low', 'medium', 'high'));

CREATE INDEX IF NOT EXISTS idx_mhc_risk ON meta_harness_changes(risk_level);

COMMENT ON COLUMN meta_harness_changes.risk_level IS
  'Operator-facing risk of applying this change. Drives bulk-apply opt-in/opt-out gating.';
