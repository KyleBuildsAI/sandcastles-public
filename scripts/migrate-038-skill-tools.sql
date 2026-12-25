-- SandCastles Migration 038: register skill_load + skill_resource tools
-- (Hermes Chapter 26.5, Prompt 4 of 7 - progressive disclosure).
--
-- Both tools are read-only against the skill library, Tier 0 (no approval).
-- All assistants get permission by default - the visibility filter inside
-- the tool implementation is what gates per-session access.

INSERT INTO tools (name, description, handler, config, enabled) VALUES
  ('skill_load',     'Load the full instructions for a skill from the catalog', 'skills', '{}', true),
  ('skill_resource', 'Load a reference file, asset, or script bundled with a skill', 'skills', '{}', true)
ON CONFLICT (name) DO NOTHING;

INSERT INTO tool_permissions (assistant_id, tool_id, allowed)
SELECT a.id, t.id, true
FROM assistants a CROSS JOIN tools t
WHERE t.name IN ('skill_load', 'skill_resource')
ON CONFLICT (assistant_id, tool_id) DO NOTHING;
