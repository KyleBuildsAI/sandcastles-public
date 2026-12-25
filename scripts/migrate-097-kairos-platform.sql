-- 097: KAIROS proactive monitoring platform.
--
-- Three tables:
--   alerts                    - the alert sink. Dashboard /alerts feed
--                               reads from here. Detectors call
--                               publishAlert() which inserts (or updates
--                               on dedup) here.
--   alert_routes              - severity → sinks fan-out config.
--                               Dispatcher reads this on every publish.
--                               Adding Discord later = one row update,
--                               no schema change.
--   kairos_detector_state     - per-detector cadence + last outcome.
--                               Survives restarts so cadence picks up
--                               where it left off; cold-start grace
--                               keys off last_evaluated_at IS NULL.
--
-- Dedup semantics: a partial unique index on (detector_id, dedupe_key)
-- WHERE resolved_at IS NULL enforces "only one ACTIVE alert per
-- (detector, key) at a time." publishAlert SELECTs an existing row,
-- bumps occurrence_count + last_seen_at if found, otherwise INSERTs.
-- When the dedup window is exceeded, callers mark the old row resolved
-- (status implicit via resolved_at IS NOT NULL) before inserting the
-- fresh one - the unique index allows multiple resolved rows per key
-- but only one active.

CREATE TABLE IF NOT EXISTS alerts (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  detector_id       TEXT NOT NULL,
  dedupe_key        TEXT NOT NULL,
  severity          TEXT NOT NULL CHECK (severity IN ('info','warn','critical')),
  title             TEXT NOT NULL,
  body              TEXT,
  context           JSONB,
  first_seen_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  occurrence_count  INT NOT NULL DEFAULT 1,
  acknowledged_at   TIMESTAMPTZ,
  acknowledged_by   TEXT,
  resolved_at       TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_alerts_detector  ON alerts(detector_id);
CREATE INDEX IF NOT EXISTS idx_alerts_severity  ON alerts(severity);
CREATE INDEX IF NOT EXISTS idx_alerts_last_seen ON alerts(last_seen_at DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_unack     ON alerts(acknowledged_at) WHERE acknowledged_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_alerts_dedupe_active ON alerts(detector_id, dedupe_key) WHERE resolved_at IS NULL;

CREATE TABLE IF NOT EXISTS alert_routes (
  severity  TEXT PRIMARY KEY CHECK (severity IN ('info','warn','critical')),
  sinks     TEXT[] NOT NULL
);

INSERT INTO alert_routes (severity, sinks) VALUES
  ('info',     ARRAY['dashboard']),
  ('warn',     ARRAY['dashboard']),
  ('critical', ARRAY['dashboard','telegram'])
ON CONFLICT (severity) DO NOTHING;

CREATE TABLE IF NOT EXISTS kairos_detector_state (
  detector_id        TEXT PRIMARY KEY,
  last_evaluated_at  TIMESTAMPTZ,
  last_outcome       TEXT,
  last_error         TEXT
);
