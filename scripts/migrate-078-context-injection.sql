-- Migration 078 - User context injection (date/time + location)
--
-- Adds three toggles to user_profile for the system-prompt user-context
-- block, plus a single-row user_location table that the get_user_location
-- tool reads from. No new settings KV table is introduced - extends the
-- existing single-row user_profile pattern (id CHECK = 1).

ALTER TABLE user_profile
    ADD COLUMN IF NOT EXISTS context_inject_datetime BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS context_inject_location BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS context_verbosity TEXT NOT NULL DEFAULT 'minimal'
        CHECK (context_verbosity IN ('minimal', 'detailed'));

CREATE TABLE IF NOT EXISTS user_location (
    id          INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    label       TEXT,
    city        TEXT,
    region      TEXT,
    country     TEXT,
    latitude    NUMERIC(9, 6),
    longitude   NUMERIC(9, 6),
    timezone    TEXT NOT NULL DEFAULT 'America/Los_Angeles',
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed the single row so PUT-style updates always have a target.
INSERT INTO user_location (id, timezone) VALUES (1, 'America/Los_Angeles')
    ON CONFLICT (id) DO NOTHING;

-- Register the two context tools in the canonical `tools` table so
-- the connected-stack block lists them and per-assistant permission
-- rows can target them. Mirrors the v1.5.0 migration-074 pattern.
INSERT INTO tools (name, description, handler, enabled) VALUES
    (
        'get_current_datetime',
        'Read-only: get the current local date/time. Resolves IANA timezone from (param > stored user_location.timezone > env TZ > America/Los_Angeles).',
        'registry:get_current_datetime',
        true
    ),
    (
        'get_user_location',
        'Read-only: return the user''s stored location (city/region/country/lat/lon/timezone). Returns { configured: false } if not set in Settings > Context.',
        'registry:get_user_location',
        true
    )
ON CONFLICT (name) DO UPDATE SET
    description = EXCLUDED.description,
    handler = EXCLUDED.handler,
    enabled = true;

-- Grant both tools to every existing assistant by default.
INSERT INTO tool_permissions (assistant_id, tool_id, allowed)
SELECT a.id, t.id, true
  FROM assistants a
  CROSS JOIN tools t
 WHERE t.name IN ('get_current_datetime', 'get_user_location')
   AND NOT EXISTS (
       SELECT 1 FROM tool_permissions tp
        WHERE tp.assistant_id = a.id AND tp.tool_id = t.id
   );
