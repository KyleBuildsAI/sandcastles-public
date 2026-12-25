-- 150: Skill security scanning (OpenClaw SkillSpector style). Discovered
-- skills carry a scan verdict before install: pattern checks + a hardened
-- LLM review look for prompt injection, hidden instructions, secret
-- exfiltration and suspicious execution in the skill body. Approving a
-- 'dangerous' candidate requires an explicit override.
ALTER TABLE skill_discovery_candidates ADD COLUMN IF NOT EXISTS scan_risk TEXT
  CHECK (scan_risk IN ('safe', 'caution', 'dangerous'));
ALTER TABLE skill_discovery_candidates ADD COLUMN IF NOT EXISTS scan_findings JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE skill_discovery_candidates ADD COLUMN IF NOT EXISTS scanned_at TIMESTAMPTZ;
