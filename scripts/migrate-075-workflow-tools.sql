-- Two new tools used by workflows + chat: a Telegram outbound
-- message sender and a read-only Postgres query runner. Both are
-- callable from the chat tool loop too - there's no workflow-only
-- vs chat-only distinction in the registry.

INSERT INTO tools (name, description, handler, enabled) VALUES
  ('telegram_send_message',
   'Send a Telegram message via the SandCastles bot. Pass the chat_id (numeric) and text (markdown ok).',
   'registry:telegram_send_message', true),
  ('postgres_query',
   'Run a read-only SQL SELECT against the SandCastles Postgres. Mutations are rejected. Returns rows + column metadata.',
   'registry:postgres_query', true)
ON CONFLICT (name) DO UPDATE SET
  description = EXCLUDED.description,
  handler = EXCLUDED.handler,
  enabled = true;

INSERT INTO tool_permissions (assistant_id, tool_id, allowed)
SELECT a.id, t.id, true
  FROM assistants a
  CROSS JOIN tools t
 WHERE t.name IN ('telegram_send_message', 'postgres_query')
   AND NOT EXISTS (
     SELECT 1 FROM tool_permissions tp
      WHERE tp.assistant_id = a.id AND tp.tool_id = t.id
   );
