-- SandCastles Migration 118: meta-harness scan schedule config.
--
-- The self-improvement loop was only reachable through the weekly report's
-- second LLM pass (plus the manual "Improve Performance Now" button). This
-- adds a singleton config row - same shape as headhunter_config - that
-- drives a dedicated BullMQ repeatable "meta-harness-scan" job:
--
--   schedule_enabled    - master switch for the background scan
--   interval_hours      - how often the scan runs (default: daily)
--   auto_apply_low_risk - opt-in: scan auto-applies risk_level='low'
--                         recommendations (bookkeeping only; apply is
--                         metadata, it does not execute changes)
--   last_scan_at        - set by the worker after each scheduled scan
--
-- The weekly Telegram narrative report keeps its own weekly cadence; this
-- table only governs the recommendation scan.

CREATE TABLE IF NOT EXISTS meta_harness_config (
  id                  int PRIMARY KEY DEFAULT 1,
  schedule_enabled    boolean NOT NULL DEFAULT true,
  interval_hours      int NOT NULL DEFAULT 24
    CONSTRAINT mhc_interval_range CHECK (interval_hours BETWEEN 1 AND 720),
  auto_apply_low_risk boolean NOT NULL DEFAULT false,
  last_scan_at        timestamptz,
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT meta_harness_config_singleton CHECK (id = 1)
);

INSERT INTO meta_harness_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

COMMENT ON TABLE meta_harness_config IS
  'Singleton schedule config for the meta-harness self-improvement scan.';
