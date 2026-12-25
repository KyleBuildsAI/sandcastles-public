-- SandCastles Migration 048 (UP) - Chapter 30: five-phase task lifecycle
-- + scoped trust system.
--
-- Adds four new tables (plan_cards, clarification_rounds, trust_rules,
-- trust_audit_log) and four new columns on `tasks`. The existing
-- nine-state `tasks.status` CHECK constraint is preserved unchanged -
-- the new lifecycle column is additive, not a replacement (the prompt
-- explicitly says "the existing nine task states remain"). Existing
-- `approval_config` / `approvals` tables are also left untouched -
-- Tier 3 PIN flow stays as-is and trust_rules wrap it.
--
-- Reversible: see migrate-048-chapter-30-down.sql.

BEGIN;

-- 1. Lifecycle phase enum + columns on `tasks`
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'lifecycle_phase') THEN
    CREATE TYPE lifecycle_phase AS ENUM (
      'intake', 'clarify', 'plan', 'approve', 'execute',
      'deliver', 'failed', 'cancelled'
    );
  END IF;
END$$;

ALTER TABLE tasks
  ADD COLUMN IF NOT EXISTS lifecycle_phase     lifecycle_phase NOT NULL DEFAULT 'intake',
  ADD COLUMN IF NOT EXISTS clarification_rounds INTEGER         NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS confidence_score    NUMERIC(3, 2)   NULL,
  ADD COLUMN IF NOT EXISTS plan_card_id        UUID            NULL;

CREATE INDEX IF NOT EXISTS idx_tasks_lifecycle_phase ON tasks(lifecycle_phase);

-- 2. plan_cards table (must exist before tasks.plan_card_id FK can be added)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'plan_card_status') THEN
    CREATE TYPE plan_card_status AS ENUM (
      'pending_approval', 'approved', 'edited', 'rejected', 'superseded'
    );
  END IF;
END$$;

CREATE TABLE IF NOT EXISTS plan_cards (
  id                              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id                         UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  summary                         TEXT NOT NULL,
  steps                           JSONB NOT NULL DEFAULT '[]'::jsonb,
  estimated_cost_min              NUMERIC(10, 6),
  estimated_cost_max              NUMERIC(10, 6),
  estimated_duration_seconds_min  INTEGER,
  estimated_duration_seconds_max  INTEGER,
  external_resources              JSONB NOT NULL DEFAULT '{}'::jsonb,
  sensitive_operations            JSONB NOT NULL DEFAULT '[]'::jsonb,
  output_format                   TEXT,
  status                          plan_card_status NOT NULL DEFAULT 'pending_approval',
  approved_at                     TIMESTAMPTZ,
  created_at                      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_plan_cards_task   ON plan_cards(task_id);
CREATE INDEX IF NOT EXISTS idx_plan_cards_status ON plan_cards(status);

-- Now wire the back-reference FK (deferred so chicken-and-egg is fine).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.table_constraints
    WHERE table_name = 'tasks' AND constraint_name = 'tasks_plan_card_id_fkey'
  ) THEN
    ALTER TABLE tasks
      ADD CONSTRAINT tasks_plan_card_id_fkey
      FOREIGN KEY (plan_card_id) REFERENCES plan_cards(id) ON DELETE SET NULL;
  END IF;
END$$;

-- 3. clarification_rounds
CREATE TABLE IF NOT EXISTS clarification_rounds (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id            UUID NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  round_number       INTEGER NOT NULL CHECK (round_number IN (1, 2)),
  questions          JSONB NOT NULL DEFAULT '[]'::jsonb,
  confidence_before  NUMERIC(3, 2),
  confidence_after   NUMERIC(3, 2),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (task_id, round_number)
);

CREATE INDEX IF NOT EXISTS idx_clarification_rounds_task ON clarification_rounds(task_id);

-- 4. trust_rules - wraps the existing approval-tier model, doesn't replace it
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'trust_scope') THEN
    CREATE TYPE trust_scope AS ENUM ('once', 'task', 'project', 'always');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'trust_dimension') THEN
    CREATE TYPE trust_dimension AS ENUM ('source', 'tool', 'action');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'trust_effect') THEN
    CREATE TYPE trust_effect AS ENUM ('allow', 'deny', 'deny_block');
  END IF;
END$$;

CREATE TABLE IF NOT EXISTS trust_rules (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scope                 trust_scope NOT NULL,
  dimension             trust_dimension NOT NULL,
  pattern               TEXT NOT NULL,
  effect                trust_effect NOT NULL,
  task_id               UUID NULL REFERENCES tasks(id) ON DELETE CASCADE,
  project_id            UUID NULL REFERENCES projects(id) ON DELETE CASCADE,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at            TIMESTAMPTZ NULL,
  created_by_event_id   UUID NULL,
  -- A `task` scope rule MUST have task_id; a `project` scope rule MUST
  -- have project_id; `once`/`always` MUST have neither.
  CHECK (
    (scope = 'task'    AND task_id    IS NOT NULL AND project_id IS NULL)
    OR (scope = 'project' AND project_id IS NOT NULL AND task_id    IS NULL)
    OR (scope IN ('once','always') AND task_id IS NULL AND project_id IS NULL)
  )
);

CREATE INDEX IF NOT EXISTS idx_trust_rules_scope_active
  ON trust_rules(scope, dimension)
  WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_trust_rules_task    ON trust_rules(task_id)    WHERE task_id    IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_trust_rules_project ON trust_rules(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_trust_rules_pattern ON trust_rules(pattern);

-- 5. trust_audit_log - every grant / revoke / use / hard_limit_block lands here
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'trust_event_type') THEN
    CREATE TYPE trust_event_type AS ENUM ('grant', 'revoke', 'use', 'hard_limit_block');
  END IF;
END$$;

CREATE TABLE IF NOT EXISTS trust_audit_log (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type    trust_event_type NOT NULL,
  rule_id       UUID NULL REFERENCES trust_rules(id) ON DELETE SET NULL,
  task_id       UUID NULL REFERENCES tasks(id) ON DELETE SET NULL,
  pattern       TEXT NOT NULL,
  triggered_by  TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_trust_audit_log_created    ON trust_audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trust_audit_log_event_type ON trust_audit_log(event_type);
CREATE INDEX IF NOT EXISTS idx_trust_audit_log_task       ON trust_audit_log(task_id) WHERE task_id IS NOT NULL;

COMMIT;
