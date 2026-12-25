-- Wallet Guard - financial ledger for API provider accounts.
--
-- Reuses the existing cost_log table as the source of truth for
-- Sandcastles-estimated spend (no api_usage_events duplication).
-- Adds:
--   api_wallets             - one row per provider account the
--                             user holds funds in
--   api_wallet_topups       - manual top-ups against a wallet
--   provider_cost_snapshots - provider-reported spend (when sync
--                             is available; manually entered
--                             otherwise) for reconciliation
--   wallet_alerts           - in-app notification feed (no general
--                             notification table exists; this one
--                             is wallet-scoped and could be
--                             generalized later)

CREATE TABLE api_wallets (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_name            TEXT NOT NULL,
  account_label            TEXT NOT NULL,
  starting_balance_usd     NUMERIC(12, 4) NOT NULL DEFAULT 0,
  warning_threshold_usd    NUMERIC(12, 4) NOT NULL DEFAULT 10,
  low_threshold_usd        NUMERIC(12, 4) NOT NULL DEFAULT 5,
  critical_threshold_usd   NUMERIC(12, 4) NOT NULL DEFAULT 1,
  auto_pause_enabled       BOOLEAN NOT NULL DEFAULT false,
  is_active                BOOLEAN NOT NULL DEFAULT true,
  -- Optional: track when the provider last cost-synced. Used by the
  -- reconciliation view to show staleness ("last synced 3h ago").
  last_synced_at           TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Provider + label uniquely identify a wallet so duplicate
  -- creation through the UI is rejected at the constraint level.
  UNIQUE (provider_name, account_label),
  CHECK (warning_threshold_usd >= low_threshold_usd),
  CHECK (low_threshold_usd >= critical_threshold_usd),
  CHECK (critical_threshold_usd >= 0)
);

CREATE INDEX idx_api_wallets_active ON api_wallets(is_active) WHERE is_active = true;
CREATE INDEX idx_api_wallets_provider ON api_wallets(provider_name);

CREATE TABLE api_wallet_topups (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_id   UUID NOT NULL REFERENCES api_wallets(id) ON DELETE CASCADE,
  amount_usd  NUMERIC(12, 4) NOT NULL,
  note        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (amount_usd > 0)
);
CREATE INDEX idx_topups_wallet ON api_wallet_topups(wallet_id, created_at DESC);

CREATE TABLE provider_cost_snapshots (
  id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Soft FK: the snapshot may pre-date wallet creation, or a wallet
  -- may not exist yet. We match by provider_name at query time.
  provider_name              TEXT NOT NULL,
  period_start               TIMESTAMPTZ NOT NULL,
  period_end                 TIMESTAMPTZ NOT NULL,
  provider_reported_cost_usd NUMERIC(12, 4) NOT NULL,
  -- 'manual' for user-entered, 'api' for sync'd from a provider's
  -- usage endpoint. Future adapters add 'webhook', etc.
  source                     TEXT NOT NULL DEFAULT 'manual',
  raw_json                   JSONB,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (period_end >= period_start),
  CHECK (provider_reported_cost_usd >= 0),
  CHECK (source IN ('manual', 'api', 'webhook'))
);
CREATE INDEX idx_snapshots_provider_period ON provider_cost_snapshots(provider_name, period_end DESC);

CREATE TABLE wallet_alerts (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_id   UUID REFERENCES api_wallets(id) ON DELETE CASCADE,
  -- 'info', 'warning', 'low', 'critical', 'error' - matches the
  -- prompt's notification types so the UI can pick a tone color.
  severity    TEXT NOT NULL,
  title       TEXT NOT NULL,
  message     TEXT NOT NULL,
  -- Stable key for dedup so the same alert doesn't fire on every
  -- math-recompute. Examples: "wallet:UUID:critical",
  -- "reconcile:UUID:mismatch".
  alert_key   TEXT,
  is_read     BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (severity IN ('info', 'warning', 'low', 'critical', 'error'))
);
CREATE INDEX idx_alerts_unread ON wallet_alerts(created_at DESC) WHERE is_read = false;
CREATE INDEX idx_alerts_wallet ON wallet_alerts(wallet_id, created_at DESC);
CREATE INDEX idx_alerts_dedup ON wallet_alerts(alert_key, created_at DESC) WHERE alert_key IS NOT NULL;
