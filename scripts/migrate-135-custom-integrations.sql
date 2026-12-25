-- migrate-135-custom-integrations: user-added service integrations.
--
-- Integrations connect SandCastles to a SPECIFIC external service (Slack,
-- Discord, GitHub, a custom API) via a webhook URL or an API key. This is a
-- different thing from an MCP server (a protocol that exposes tools to the AI
-- model). Built-in integrations (Google Calendar, Gmail) stay env/config-based;
-- these are the ones a user can add at runtime from the UI.
CREATE TABLE IF NOT EXISTS custom_integrations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind       text NOT NULL CHECK (kind IN ('webhook', 'api_key')),
  service    text NOT NULL,                       -- slack / discord / github / custom …
  label      text NOT NULL,                       -- friendly display name
  config     jsonb NOT NULL DEFAULT '{}'::jsonb,  -- webhook: {url}; api_key: {value, base_url?}
  enabled    boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Fan alerts out to enabled webhook integrations too. The webhook sink is a
-- no-op when no webhook integrations exist, so this is safe on day one.
UPDATE alert_routes SET sinks = array_append(sinks, 'webhook')
  WHERE severity IN ('critical', 'warn') AND NOT ('webhook' = ANY(sinks));
