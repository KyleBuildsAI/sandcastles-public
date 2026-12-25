-- SandCastles Migration 122: SandBar Design history + categories.
--
-- SandBar generated a full HTML document in one synchronous request. A complete
-- build can take several minutes, which blows past the browser's fetch timeout
-- ("Failed to fetch"). Generation is now async: a row is created immediately,
-- the LLM fills it in the background, and the UI polls. That same row is the
-- durable history, tagged with a category so past builds can be browsed.

CREATE TABLE IF NOT EXISTS sandbar_designs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  prompt      text NOT NULL,
  category    text NOT NULL DEFAULT 'other',
  model       text,
  status      text NOT NULL DEFAULT 'pending'
    CONSTRAINT sandbar_status_check CHECK (status IN ('pending', 'done', 'error')),
  html        text,
  error       text,
  parent_id   uuid REFERENCES sandbar_designs(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sandbar_created  ON sandbar_designs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sandbar_category ON sandbar_designs(category);

COMMENT ON TABLE sandbar_designs IS
  'History of SandBar Design generations (async build + durable output), tagged by category.';
