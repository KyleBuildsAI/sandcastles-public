DROP TABLE IF EXISTS kairos_detector_state;
DROP TABLE IF EXISTS alert_routes;
DROP INDEX IF EXISTS idx_alerts_dedupe_active;
DROP INDEX IF EXISTS idx_alerts_unack;
DROP INDEX IF EXISTS idx_alerts_last_seen;
DROP INDEX IF EXISTS idx_alerts_severity;
DROP INDEX IF EXISTS idx_alerts_detector;
DROP TABLE IF EXISTS alerts;
