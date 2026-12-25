-- Save-as-skill from chat: conversation-sourced skill candidates carry their
-- LLM-drafted instructions (GitHub-sourced candidates keep pulling the README
-- at approve time; when this column is set, approve prefers it).
ALTER TABLE skill_discovery_candidates ADD COLUMN IF NOT EXISTS instructions text;
