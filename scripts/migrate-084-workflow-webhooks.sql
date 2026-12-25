-- 084: Wire webhook trigger nodes to a public POST endpoint.
--
-- Workflows have always offered "Webhook (inbound POST)" as a trigger
-- mode in the editor with `webhook_path` and `webhook_secret` fields,
-- but the trigger was UI-only - there was no router for the public
-- /v1/webhooks/<path> endpoint, so external systems (Stripe, GitHub,
-- IFTTT, Zapier) couldn't fire a workflow.
--
-- After this migration:
--   * `workflow_webhooks` maps a global-unique `path` to a
--     (workflow_id, trigger_node_id) pair, plus an optional shared
--     secret. A workflow can host multiple webhook triggers (one row
--     per trigger node).
--   * Saving a workflow with one or more webhook triggers upserts
--     these rows (lib/workflows/webhook-sync.ts).
--   * POST /v1/webhooks/<path> looks up the row, validates the secret
--     when set, and calls executeWorkflow with the request body as
--     payload.

CREATE TABLE workflow_webhooks (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id     UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  trigger_node_id TEXT NOT NULL,
  path            TEXT NOT NULL,
  secret          TEXT,
  enabled         BOOLEAN NOT NULL DEFAULT true,
  hit_count       INTEGER NOT NULL DEFAULT 0,
  last_hit_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (path),
  UNIQUE (workflow_id, trigger_node_id)
);

CREATE INDEX idx_workflow_webhooks_workflow ON workflow_webhooks(workflow_id);
