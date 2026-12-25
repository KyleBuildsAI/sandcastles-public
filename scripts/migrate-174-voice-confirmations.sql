-- Voice approval envelopes are private runtime data, never provider credentials.
CREATE TABLE IF NOT EXISTS voice_confirmations (
 id uuid PRIMARY KEY,
 token_hash char(64) NOT NULL UNIQUE,
 source text NOT NULL CHECK(source IN ('ha','iphone','dashboard')),
 session_id text NOT NULL,
 request jsonb NOT NULL,
 decision jsonb NOT NULL,
 prepared jsonb NOT NULL,
 summary text NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','declined','superseded')),
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL DEFAULT now()+interval '60 seconds',
 consumed_at timestamptz
);
CREATE INDEX IF NOT EXISTS voice_confirmations_session ON voice_confirmations(source,session_id,created_at DESC);
CREATE TABLE IF NOT EXISTS voice_audit (
 id uuid PRIMARY KEY,
 event text NOT NULL,
 source text NOT NULL,
 session_id text,
 confirmation_id uuid REFERENCES voice_confirmations(id),
 summary text NOT NULL,
 outcome text,
 details jsonb NOT NULL DEFAULT '{}'::jsonb,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_audit_recent ON voice_audit(created_at DESC);
CREATE TABLE IF NOT EXISTS voice_action_runs (
 task_id uuid PRIMARY KEY,
 action_name text NOT NULL,
 source text NOT NULL,
 session_id text,
 status text NOT NULL CHECK(status IN ('running','completed','failed')),
 summary text NOT NULL,
 error text,
 created_at timestamptz NOT NULL DEFAULT now(),
 completed_at timestamptz
);
