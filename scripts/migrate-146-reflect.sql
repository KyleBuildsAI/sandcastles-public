-- Reflect: stored AI-written usage reflections (the narrative reports the
-- user generates on the Reflect page). Aggregate stats are computed live;
-- only the narratives persist.
CREATE TABLE IF NOT EXISTS reflect_reports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  months      int NOT NULL DEFAULT 3,
  body        text NOT NULL,
  question    text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
