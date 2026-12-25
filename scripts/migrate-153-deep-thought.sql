-- 153: Deep Thought - a deliberation engine for personal, high-stakes
-- questions. One row per session; the engine appends journal entries as
-- it reasons in rounds over hours, then writes the composed answer.
CREATE TABLE IF NOT EXISTS deep_thought_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  question TEXT NOT NULL,
  model TEXT,
  use_memory BOOLEAN NOT NULL DEFAULT true,
  duration_minutes INT NOT NULL DEFAULT 120,
  status TEXT NOT NULL DEFAULT 'thinking',      -- thinking | composing | done | error | cancelled
  phase TEXT NOT NULL DEFAULT 'understanding',  -- understanding | exploration | deliberation | composition
  wrap_requested BOOLEAN NOT NULL DEFAULT false,
  cancel_requested BOOLEAN NOT NULL DEFAULT false,
  rounds_completed INT NOT NULL DEFAULT 0,
  journal JSONB NOT NULL DEFAULT '[]'::jsonb,
  answer TEXT,
  error TEXT,
  tokens_used BIGINT NOT NULL DEFAULT 0,
  cost_usd NUMERIC(10,4) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_deep_thought_status ON deep_thought_sessions (status, created_at DESC);
