-- Revert migrate-135-custom-integrations.
UPDATE alert_routes SET sinks = array_remove(sinks, 'webhook');
DROP TABLE IF EXISTS custom_integrations;
