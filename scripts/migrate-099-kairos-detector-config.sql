-- 099: kairos_detector_config - runtime-tunable knobs for KAIROS detectors.
--
-- Migration target list: the 6 hardcoded constants previously marked
-- with `// TODO(brain): move to kairos_detector_config table` anchors:
--
--   workflow-failure-streak.threshold_n           (was THRESHOLD_N = 3)
--   workflow-failure-streak.lookback_hours        (was LOOKBACK_HOURS = 24)
--   workflow-failure-streak.critical_severity_at  (was CRITICAL_SEVERITY_AT = 5)
--   litellm-error-spike.window_minutes            (was WINDOW_MINUTES = 60)
--   litellm-error-spike.min_calls                 (was MIN_CALLS = 5)
--   litellm-error-spike.error_rate_threshold      (was ERROR_RATE_THRESHOLD = 20)
--
-- Behavior-preservation contract: seed values match the current
-- hardcoded constants exactly. Detectors retain a DEFAULT_CONFIG
-- fallback, so a missing row → the const value, identical to
-- pre-migration behavior. Reset-to-default is a row DELETE.
--
-- Detector 1 (scheduled-workflow-missed-window) is intentionally NOT
-- migrated this round - its TOLERANCE_SECONDS / JITTER_SECONDS knobs
-- live behind a different anchor text and ship in a future prompt
-- (kept the asymmetry contained per Brain's scope discipline).

CREATE TABLE IF NOT EXISTS kairos_detector_config (
  detector_id  TEXT NOT NULL,
  key          TEXT NOT NULL,
  value        JSONB NOT NULL,
  data_type    TEXT NOT NULL CHECK (data_type IN ('integer', 'float', 'string', 'boolean')),
  description  TEXT,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (detector_id, key)
);

INSERT INTO kairos_detector_config (detector_id, key, value, data_type, description) VALUES
  ('workflow-failure-streak', 'threshold_n', '3'::jsonb, 'integer',
   'Consecutive failed runs before alerting'),
  ('workflow-failure-streak', 'lookback_hours', '24'::jsonb, 'integer',
   'How far back (in hours) to look for run history when computing streaks'),
  ('workflow-failure-streak', 'critical_severity_at', '5'::jsonb, 'integer',
   'Streak length at which severity escalates from warn to critical'),
  ('litellm-error-spike', 'window_minutes', '60'::jsonb, 'integer',
   'Rolling window (in minutes) over which the model error rate is computed'),
  ('litellm-error-spike', 'min_calls', '5'::jsonb, 'integer',
   'Minimum total calls in the window before evaluating error rate'),
  ('litellm-error-spike', 'error_rate_threshold', '20'::jsonb, 'integer',
   'Warn-fire percentage threshold (0-100); critical fires at 50% inline')
ON CONFLICT (detector_id, key) DO NOTHING;
