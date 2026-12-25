-- Proactive heartbeat: critical KAIROS alerts also fan out to web push
-- (phone lock screen) alongside the existing dashboard/telegram/webhook
-- sinks. Idempotent: only appends when 'push' isn't already routed.
UPDATE alert_routes
   SET sinks = array_append(sinks, 'push')
 WHERE severity = 'critical'
   AND NOT ('push' = ANY(sinks));
