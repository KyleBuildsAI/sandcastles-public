-- SandCastles Migration 050: web_search tool (v1.4.1)
--
-- Seeds web_search into the canonical `tools` table, grants to the
-- researcher and general assistants (the v1.4.0 Phase A.5 sweep
-- removed web_search from agent.tools[] when the tool didn't exist;
-- this migration restores it to the agent definitions whose job
-- depends on finding URLs, not just fetching given ones).
--
-- Idempotent. Safe to re-run.
--
-- Routes through the v1.4.0 three-way parity (Phase A.2): every
-- agent.tools[] entry will exist in tools (this migration), and a
-- tool_permissions row exists for the agent's assistant.
--
-- Requires sandcastles-searxng container running and BRAVE_API_KEY
-- set in .env.

BEGIN;

-- 1. Register web_search in the tools table.
INSERT INTO tools (name, description, handler) VALUES
    (
        'web_search',
        'Search the web via SearXNG (primary) with Brave API fallback. Returns titled URLs with snippets. URLs returned carry implicit search_result provenance for downstream web_fetch calls.',
        'web-search'
    )
ON CONFLICT (name) DO NOTHING;

-- 2. Grant web_search to the assistants that back research-shaped agents.
--    Per direction: researcher + general (NOT coder - coder's job is
--    code, not URL discovery). If you later add another research-shape
--    assistant, add a similar INSERT.
INSERT INTO tool_permissions (assistant_id, tool_id, allowed)
SELECT a.id, t.id, true
  FROM assistants a, tools t
 WHERE a.slug IN ('researcher', 'general')
   AND t.name = 'web_search'
ON CONFLICT (assistant_id, tool_id) DO UPDATE SET allowed = true;

-- 3. Restore web_search to the agent definitions whose work depends on
--    discovering URLs. Phase A.5 stripped this from every agent when
--    the tool wasn't implemented; now that it ships, restore for the
--    agents that need it.
--
--    NOT restoring globally - only agents whose job is to find URLs
--    rather than just fetch given ones. The user can add to others
--    individually through the agent settings UI if needed.
UPDATE agents
   SET tools = ARRAY(SELECT DISTINCT unnest(tools || ARRAY['web_search']))
 WHERE slug IN (
    'research',
    'general-agent',
    'market-research',
    'competitive-analysis',
    'business-plan',
    'blog-writer',
    'travel-planner',
    'learning-assistant',
    'seo-optimizer',
    'doc-writer'
 );

COMMIT;
