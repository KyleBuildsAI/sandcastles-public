-- 138: Autofill memory + self-learning for the computer-use form filler.
--  autofill_memory: known field -> value mappings (the "smart" store; the agent
--                   only fills from here, so it never hallucinates a value).
--  autofill_feedback: thumbs-down corrections with a comment, used to learn.
--  autofill_policy: a single evolving instruction block the agent is prompted
--                   with; rewritten automatically from feedback.
CREATE TABLE IF NOT EXISTS autofill_memory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  field_key text UNIQUE NOT NULL,
  field_label text NOT NULL,
  value text NOT NULL,
  field_type text NOT NULL DEFAULT 'text',
  source text NOT NULL DEFAULT 'user',   -- user | autofill | correction | resume
  use_count int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS autofill_feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  field_key text,
  field_label text,
  wrong_value text,
  correct_value text,
  comment text,
  applied boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS autofill_policy (
  id int PRIMARY KEY DEFAULT 1,
  instructions text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO autofill_policy (id, instructions) VALUES (1, '') ON CONFLICT (id) DO NOTHING;
