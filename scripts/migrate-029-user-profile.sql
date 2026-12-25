-- SandCastles Migration 029: User profile (single-user system)
CREATE TABLE IF NOT EXISTS user_profile (
    id          INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    username    VARCHAR(64) NOT NULL DEFAULT 'User',
    avatar_url  TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO user_profile (id, username) VALUES (1, 'User') ON CONFLICT (id) DO NOTHING;
