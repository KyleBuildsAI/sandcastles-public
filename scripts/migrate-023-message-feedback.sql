-- Message feedback: thumbs up/down with optional notes for improvement tracking.
CREATE TABLE IF NOT EXISTS message_feedback (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id  uuid NOT NULL,
  task_id     uuid,
  rating      text NOT NULL CHECK (rating IN ('up', 'down')),
  note        text,
  model_used  text,
  assistant_slug text,
  created_at  timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_message_feedback_message ON message_feedback(message_id);
CREATE INDEX IF NOT EXISTS idx_message_feedback_rating ON message_feedback(rating);
CREATE INDEX IF NOT EXISTS idx_message_feedback_created ON message_feedback(created_at DESC);
