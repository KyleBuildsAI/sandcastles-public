-- Junction table: which MCP servers are assigned to which assistants.
-- When an assistant is selected in chat, only its assigned MCPs are shown.
CREATE TABLE IF NOT EXISTS assistant_mcp_servers (
  assistant_id uuid NOT NULL REFERENCES assistants(id) ON DELETE CASCADE,
  mcp_server_id uuid NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT NOW(),
  PRIMARY KEY (assistant_id, mcp_server_id)
);
