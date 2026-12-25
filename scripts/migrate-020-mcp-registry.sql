CREATE TABLE IF NOT EXISTS mcp_servers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text NOT NULL UNIQUE,
  description     text NOT NULL,
  category        text NOT NULL DEFAULT 'utility',
  transport       text NOT NULL DEFAULT 'stdio',
  install_command text NOT NULL,
  source_url      text,
  env_vars        jsonb DEFAULT '[]'::jsonb,
  config          jsonb DEFAULT '{}'::jsonb,
  enabled         boolean NOT NULL DEFAULT false,
  status          text NOT NULL DEFAULT 'registered',
  last_health_at  timestamptz,
  created_at      timestamptz NOT NULL DEFAULT NOW(),
  updated_at      timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT mcp_category_check CHECK (category IN ('productivity','development','communication','data','media','smart-home','notes','search','finance','devops','cloud','ai','utility')),
  CONSTRAINT mcp_transport_check CHECK (transport IN ('stdio','sse','http')),
  CONSTRAINT mcp_status_check CHECK (status IN ('registered','connected','error','disabled'))
);

CREATE INDEX IF NOT EXISTS idx_mcp_servers_category ON mcp_servers(category);
CREATE INDEX IF NOT EXISTS idx_mcp_servers_enabled ON mcp_servers(enabled) WHERE enabled = true;
