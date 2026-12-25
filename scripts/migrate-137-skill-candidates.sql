-- 137: GitHub discovery for Skills. skill_discovery_candidates holds trending
-- agent-skill repos found on GitHub, pending human approve/reject before they
-- become real skills. source_url is UNIQUE so re-running discovery never
-- duplicates, and approval also dedupes against the skills table by slug/name.
-- (Named distinctly from AutoSkill's skill_candidates table, migrate-012.)
CREATE TABLE IF NOT EXISTS skill_discovery_candidates (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL,
  slug        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  source_url  TEXT NOT NULL UNIQUE,
  source      TEXT NOT NULL DEFAULT 'github',
  stars       INTEGER NOT NULL DEFAULT 0,
  category    TEXT,
  status      TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_skill_discovery_status ON skill_discovery_candidates(status);
