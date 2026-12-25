-- SandCastles Migration 119: executable recommendation actions.
--
-- Until now "apply" was bookkeeping: it flagged a recommendation as done
-- without changing anything. This adds an optional machine-executable
-- payload so the meta-harness can actually improve the system:
--
--   action           - {"type": "<registry key>", "params": {...}} or NULL.
--                      Types are whitelisted in lib/meta-harness/actions.ts;
--                      arbitrary code/SQL is never executed.
--   executed_at      - when the action ran (NULL for advisory-only recs).
--   execution_result - jsonb outcome written by the executor ({ok, detail}
--                      or {ok:false, error}).
--
-- Low-risk actioned recommendations may auto-execute during the scheduled
-- scan when meta_harness_config.auto_apply_low_risk is on; medium/high
-- always wait for an operator Apply.

ALTER TABLE meta_harness_changes
  ADD COLUMN IF NOT EXISTS action jsonb,
  ADD COLUMN IF NOT EXISTS executed_at timestamptz,
  ADD COLUMN IF NOT EXISTS execution_result jsonb;

COMMENT ON COLUMN meta_harness_changes.action IS
  'Optional whitelisted executable payload {"type","params"}; NULL = advisory-only.';

-- One-time backfill: the 2026-07-05 scheduler bug (see migration 118 /
-- commit 03164b2) fired seven spurious scans in one day and filed the same
-- advice repeatedly before title-dedup existed. Dismiss the older
-- duplicates, keeping the newest pending row of each title.
UPDATE meta_harness_changes
SET status = 'dismissed',
    applied_notes = 'auto-dismissed: duplicate of a newer pending recommendation (migration 119 backfill)',
    updated_at = NOW()
WHERE status = 'pending'
  AND id NOT IN (
    SELECT DISTINCT ON (lower(title)) id
    FROM meta_harness_changes
    WHERE status = 'pending'
    ORDER BY lower(title), created_at DESC
  );
