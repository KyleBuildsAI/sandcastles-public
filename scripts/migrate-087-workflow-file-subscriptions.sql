-- 087: Wire file_uploaded trigger nodes to /v1/files/upload.
--
-- The "File uploaded" trigger mode in the workflow editor has always
-- carried a file_path_glob field (placeholder "uploads/*.pdf"), but
-- nothing read it. Saving a workflow with mode=file_uploaded did NOT
-- subscribe it to anything - uploads never fired the workflow.
--
-- After this migration:
--   * `workflow_file_subscriptions` maps each file_uploaded trigger
--     node to a workflow + optional path glob.
--   * Saving a workflow with file_uploaded triggers upserts these
--     rows (lib/workflows/file-trigger-sync.ts).
--   * /v1/files/upload fires matching subscriptions fire-and-forget
--     after the file row is persisted (lib/workflows/file-trigger-fire.ts).

CREATE TABLE workflow_file_subscriptions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id     UUID NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  trigger_node_id TEXT NOT NULL,
  path_glob       TEXT,
  enabled         BOOLEAN NOT NULL DEFAULT true,
  hit_count       INTEGER NOT NULL DEFAULT 0,
  last_hit_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workflow_id, trigger_node_id)
);

CREATE INDEX idx_file_subs_enabled ON workflow_file_subscriptions(enabled) WHERE enabled = true;
