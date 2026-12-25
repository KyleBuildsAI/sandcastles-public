-- SandCastles Migration 050 (DOWN)
--
-- Reverses migrate-050-web-search-tool.sql. Operator-driven; the
-- deploy ledger never runs *-down.sql files.
--
-- Removes web_search from the agent definitions, drops the
-- tool_permissions grants, and removes the tools row.

BEGIN;

UPDATE agents
   SET tools = array_remove(tools, 'web_search')
 WHERE 'web_search' = ANY(tools);

DELETE FROM tool_permissions
 WHERE tool_id = (SELECT id FROM tools WHERE name = 'web_search');

DELETE FROM tools WHERE name = 'web_search';

COMMIT;
