-- 147: Channels - per-channel settings for the chat-channel bridges (Telegram,
-- Discord, Web, and the roadmap catalog: WhatsApp, Slack, Signal, iMessage,
-- Matrix, Teams, Google Chat, Email). Tokens stay in .env; this table only
-- stores the enabled flag and non-secret options.
CREATE TABLE IF NOT EXISTS channel_configs (
  id         TEXT PRIMARY KEY,
  enabled    BOOLEAN NOT NULL DEFAULT true,
  config     JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
