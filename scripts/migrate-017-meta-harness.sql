CREATE TABLE IF NOT EXISTS meta_harness_changes (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id       uuid REFERENCES reports(id) ON DELETE CASCADE,
  title           text NOT NULL,
  rationale       text NOT NULL,
  category        text NOT NULL DEFAULT 'general',
  severity        text NOT NULL DEFAULT 'info',
  status          text NOT NULL DEFAULT 'pending',
  details         jsonb DEFAULT '{}'::jsonb,
  applied_notes   text,
  applied_at      timestamptz,
  rejected_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT NOW(),
  updated_at      timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT mhc_status_check CHECK (status IN ('pending', 'applied', 'rejected', 'dismissed')),
  CONSTRAINT mhc_severity_check CHECK (severity IN ('info', 'warn', 'critical'))
);

CREATE INDEX IF NOT EXISTS idx_mhc_report ON meta_harness_changes(report_id);
CREATE INDEX IF NOT EXISTS idx_mhc_status ON meta_harness_changes(status);
CREATE INDEX IF NOT EXISTS idx_mhc_created ON meta_harness_changes(created_at DESC);
