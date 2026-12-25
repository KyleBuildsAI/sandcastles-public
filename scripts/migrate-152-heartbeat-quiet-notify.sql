-- 152: Heartbeat - make quiet hours optional and add a push-notify toggle.
-- quiet_enabled=false means no overnight suppression at all. notify_push=true
-- sends a mobile/web push whenever a beat needs attention.
ALTER TABLE heartbeat_config ADD COLUMN IF NOT EXISTS quiet_enabled BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE heartbeat_config ADD COLUMN IF NOT EXISTS notify_push BOOLEAN NOT NULL DEFAULT true;
