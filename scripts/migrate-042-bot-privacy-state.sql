-- SandCastles Migration 042: per-bot privacy state for Telegram and Discord
-- (Builder Prompt 2 of 5: Cross-Interface /private Parity).
--
-- Both bots persist a "default privacy state per chat / channel" so that
-- /private_on (Telegram) or /private-on (Discord) survives a bot restart.
-- The privacy directive on the wire is still the same `privacy:"required"`
-- field every interface produces (Hard Rule 7 / Layer 16) - these tables
-- only remember "is this chat currently in Private mode?" so the bot
-- knows whether to attach the directive on the next inbound message.

CREATE TABLE IF NOT EXISTS telegram_chat_state (
  chat_id          BIGINT      PRIMARY KEY,
  privacy_required BOOLEAN     NOT NULL DEFAULT false,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS discord_channel_state (
  channel_id       VARCHAR(64) PRIMARY KEY,
  privacy_required BOOLEAN     NOT NULL DEFAULT false,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
