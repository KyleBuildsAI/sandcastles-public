-- 142: Heartbeat - OpenClaw-style proactive pulse. On a configurable interval
-- the agent wakes, reads a user-editable checklist, looks at a live system
-- snapshot, and either raises something that needs attention or replies
-- HEARTBEAT_OK and stays silent. heartbeat_config is a single row (id=1);
-- heartbeat_beats is the log of every pulse.
CREATE TABLE IF NOT EXISTS heartbeat_config (
  id               SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  enabled          BOOLEAN NOT NULL DEFAULT false,
  interval_minutes INTEGER NOT NULL DEFAULT 30 CHECK (interval_minutes BETWEEN 5 AND 1440),
  checklist        TEXT NOT NULL DEFAULT '',
  quiet_start      SMALLINT NOT NULL DEFAULT 23 CHECK (quiet_start BETWEEN 0 AND 23),
  quiet_end        SMALLINT NOT NULL DEFAULT 8 CHECK (quiet_end BETWEEN 0 AND 23),
  last_beat_at     TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO heartbeat_config (id, checklist) VALUES (1,
'## Check on each beat
- Any failed tasks or errors since the last beat?
- Any approvals, reviews, or suggestions waiting on me?
- Anything scheduled soon that looks off?

## Rules
- Only raise something if it genuinely needs attention
- During quiet hours, stay silent unless it is urgent
- If all is well, reply exactly: HEARTBEAT_OK')
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS heartbeat_beats (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  status      TEXT NOT NULL DEFAULT 'running'
                CHECK (status IN ('running', 'ok', 'attention', 'error')),
  trigger     TEXT NOT NULL DEFAULT 'schedule',   -- schedule | manual
  result      TEXT,                                -- the agent's reply (or error)
  quiet_hours BOOLEAN NOT NULL DEFAULT false,
  duration_ms INTEGER,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_heartbeat_beats_created ON heartbeat_beats(created_at DESC);
