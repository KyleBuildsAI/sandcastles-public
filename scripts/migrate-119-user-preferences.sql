-- 119: cross-device preferences. A server-side store so UI/settings follow the
-- user across devices and sessions instead of living only in per-device
-- localStorage. Single-admin singleton for now (id = 1); a user_id column can
-- be added when multi-user lands.
CREATE TABLE IF NOT EXISTS user_preferences (
  id         int PRIMARY KEY DEFAULT 1,
  prefs      jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT user_preferences_singleton CHECK (id = 1)
);
INSERT INTO user_preferences (id) VALUES (1) ON CONFLICT (id) DO NOTHING;
