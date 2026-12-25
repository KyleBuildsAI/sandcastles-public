-- SandCastles Migration 053: OpenRouter catalog refresher (v1.5.0).
--
-- Creates two tables to support the biweekly OR catalog refresher:
--
--   * openrouter_catalog_snapshot - append-only log of every refresh
--     run. Stores the raw `/api/v1/models` response so a regression
--     can be diagnosed by diffing snapshots, plus a counts summary
--     for the dashboard's "Last refreshed at …" panel.
--
--   * pending_models - staging area for OR catalog entries the
--     refresher discovered. The dashboard shows a "Pending models
--     (N)" badge; an admin approves or rejects each row. Approved
--     rows INSERT into model_registry with the proposed fields and
--     are then deleted from this table.

CREATE TABLE IF NOT EXISTS openrouter_catalog_snapshot (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  fetched_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  raw             JSONB NOT NULL,
  model_count     INT NOT NULL,
  staged_count    INT NOT NULL DEFAULT 0,
  skipped_count   INT NOT NULL DEFAULT 0,
  error           TEXT
);

CREATE INDEX IF NOT EXISTS idx_openrouter_catalog_snapshot_fetched_at
  ON openrouter_catalog_snapshot(fetched_at DESC);

CREATE TABLE IF NOT EXISTS pending_models (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  upstream_id              TEXT NOT NULL,
  proposed_name            TEXT NOT NULL UNIQUE,
  provider                 TEXT NOT NULL DEFAULT 'openrouter',
  proposed_tier            TEXT NOT NULL CHECK (proposed_tier IN ('fast','balanced','frontier')),
  proposed_input_cost      NUMERIC(10,4) NOT NULL,
  proposed_output_cost     NUMERIC(10,4) NOT NULL,
  proposed_context_window  INT NOT NULL DEFAULT 200000,
  proposed_max_tokens      INT NOT NULL DEFAULT 8192,
  proposed_litellm_model   TEXT NOT NULL,
  capabilities             TEXT[] NOT NULL DEFAULT '{}',
  metadata                 JSONB NOT NULL DEFAULT '{}',
  status                   TEXT NOT NULL DEFAULT 'pending'
                                 CHECK (status IN ('pending','approved','rejected')),
  discovered_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at               TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_pending_models_status
  ON pending_models(status, discovered_at DESC);
