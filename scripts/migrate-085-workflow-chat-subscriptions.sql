-- 085: Wire chat_message trigger nodes to fan out from /v1/chat.
--
-- The "Chat message" trigger mode in the workflow editor has always
-- carried a chat_assistant_slug field (blank = any assistant), but
-- nothing read it. Saving a workflow with mode=chat_message did NOT
-- subscribe it to anything - incoming chats never fired the workflow.
--
-- After this migration:
--   * `workflow_chat_subscriptions` maps each chat_message trigger
--     node to a workflow + optional assistant filter.
--   * Saving a workflow with chat_message triggers upserts these rows
--     (lib/workflows/chat-trigger-sync.ts).
--   * /v1/chat fires matching subscriptions fire-and-forget after the
--     user message is persisted (lib/workflows/chat-trigger-fire.ts).

CREATE TABLE workflow_chat_subscriptions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id     UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  trigger_node_id TEXT NOT NULL,
  assistant_slug  TEXT,
  enabled         BOOLEAN NOT NULL DEFAULT true,
  hit_count       INTEGER NOT NULL DEFAULT 0,
  last_hit_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workflow_id, trigger_node_id)
);

-- Lookup at chat-send time is `WHERE enabled AND (assistant_slug IS NULL
-- OR assistant_slug = $1)`. The partial index covers the assistant-
-- specific case; the NULL case is rare and small enough not to need
-- its own index.
CREATE INDEX idx_chat_subs_assistant_slug
  ON workflow_chat_subscriptions(assistant_slug)
  WHERE enabled = true AND assistant_slug IS NOT NULL;

CREATE INDEX idx_chat_subs_any_assistant
  ON workflow_chat_subscriptions(workflow_id)
  WHERE enabled = true AND assistant_slug IS NULL;
