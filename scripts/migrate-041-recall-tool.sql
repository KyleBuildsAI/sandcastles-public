-- SandCastles Migration 041: register recall_search tool
-- (Hermes Chapter 26.5, Prompt 7 of 7).

INSERT INTO tools (name, description, handler, config, enabled) VALUES
  ('recall_search', 'Hybrid lexical+semantic search over past conversation history with tiered summarization', 'recall', '{}', true)
ON CONFLICT (name) DO NOTHING;

INSERT INTO tool_permissions (assistant_id, tool_id, allowed)
SELECT a.id, t.id, true
FROM assistants a CROSS JOIN tools t
WHERE t.name = 'recall_search'
ON CONFLICT (assistant_id, tool_id) DO NOTHING;
