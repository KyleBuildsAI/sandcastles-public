/**
 * Discord bot - third inbound interface (Layer 16 / Builder Prompt 2 of 5).
 *
 * Surface: three slash commands for Private mode parity with Telegram.
 *   /private message:<text>   - one-shot Private mode for a single message
 *   /private-on               - flip Private mode on persistently for the channel
 *   /private-off              - flip Private mode off for the channel
 *
 * State scope: per CHANNEL, not per user. If anyone in #foo flips
 * /private-on, every subsequent message in #foo is Private mode for
 * everyone in that channel until /private-off. Persisted in
 * `discord_channel_state` (Migration 042).
 *
 * Soft-skip behavior: if DISCORD_BOT_TOKEN / DISCORD_APPLICATION_ID are
 * not configured, the bot logs an info-level "skipped" message and
 * returns without throwing. Mirrors the Telegram bot pattern so empty
 * env doesn't crash the API.
 *
 * Hard Rule 7 (no interface-specific privacy logic in the API): this
 * module sends `privacy:"required"` on the wire - exactly the same
 * field the dashboard, CLI, and Telegram bot send.
 */

import {
  Client,
  GatewayIntentBits,
  EmbedBuilder,
  REST,
  Routes,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type Interaction,
} from "discord.js";
import { signToken } from "./auth.js";
import { query } from "./db.js";
import { logEvent } from "./observability/logger.js";
import { setChannelRuntime } from "./channel-runtime.js";

const DISCORD_BOT_TOKEN = process.env.DISCORD_BOT_TOKEN ?? "";
const DISCORD_APPLICATION_ID = process.env.DISCORD_APPLICATION_ID ?? "";
const DISCORD_GUILD_ID = process.env.DISCORD_GUILD_ID ?? "";
const API_BASE = "http://localhost:3000";

// Emerald (matches the dashboard's Private bubble + CLI badge).
const PRIVACY_COLOR = 0x6ee7b7;
// Sand (matches everything else SandCastles).
const STANDARD_COLOR = 0xd4a574;

let serviceToken = "";

// Per-channel privacy state - persisted in `discord_channel_state` and
// cached in-memory so the hot path doesn't hit Postgres on every message.
const channelPrivacyCache = new Map<string, boolean>();
async function loadChannelPrivacy(channelId: string): Promise<boolean> {
  const cached = channelPrivacyCache.get(channelId);
  if (cached !== undefined) return cached;
  try {
    const { rows } = await query<{ privacy_required: boolean }>(
      "SELECT privacy_required FROM discord_channel_state WHERE channel_id = $1",
      [channelId]
    );
    const on = rows[0]?.privacy_required ?? false;
    channelPrivacyCache.set(channelId, on);
    return on;
  } catch {
    return false;
  }
}
async function setChannelPrivacy(channelId: string, on: boolean): Promise<void> {
  channelPrivacyCache.set(channelId, on);
  try {
    await query(
      `INSERT INTO discord_channel_state (channel_id, privacy_required, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (channel_id) DO UPDATE SET privacy_required = EXCLUDED.privacy_required, updated_at = NOW()`,
      [channelId, on]
    );
  } catch (err) {
    logEvent("warn", "discord", `Failed to persist channel privacy: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function apiFetch(path: string, options?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${serviceToken}`,
      ...(options?.headers ?? {}),
    },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  return res.json() as Promise<Record<string, unknown>>;
}

async function isWorkstationAvailable(): Promise<boolean> {
  try {
    const data = await apiFetch("/v1/workstation/status");
    return data.available === true;
  } catch {
    return false;
  }
}

function buildSlashCommands(): unknown[] {
  return [
    new SlashCommandBuilder()
      .setName("private")
      .setDescription("Send a one-shot Private-mode message (local workstation only)")
      .addStringOption((o) => o.setName("message").setDescription("Your prompt").setRequired(true))
      .toJSON(),
    new SlashCommandBuilder()
      .setName("private-on")
      .setDescription("Enable persistent Private mode for this channel")
      .toJSON(),
    new SlashCommandBuilder()
      .setName("private-off")
      .setDescription("Disable persistent Private mode for this channel")
      .toJSON(),
  ];
}

async function registerSlashCommands(): Promise<void> {
  const rest = new REST({ version: "10" }).setToken(DISCORD_BOT_TOKEN);
  const body = buildSlashCommands();
  if (DISCORD_GUILD_ID) {
    await rest.put(
      Routes.applicationGuildCommands(DISCORD_APPLICATION_ID, DISCORD_GUILD_ID),
      { body }
    );
    logEvent("info", "discord", `Registered ${body.length} slash commands (guild scope: ${DISCORD_GUILD_ID})`);
  } else {
    await rest.put(Routes.applicationCommands(DISCORD_APPLICATION_ID), { body });
    logEvent("info", "discord", `Registered ${body.length} slash commands (global scope - propagation can take up to 1h)`);
  }
}

async function handlePrivateMessage(interaction: ChatInputCommandInteraction, oneShotPrivate: boolean): Promise<void> {
  const channelId = interaction.channelId;
  const text = interaction.options.getString("message", true);

  const channelPrivacyOn = await loadChannelPrivacy(channelId);
  const privacyOn = oneShotPrivate || channelPrivacyOn;

  if (privacyOn && !(await isWorkstationAvailable())) {
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(PRIVACY_COLOR)
          .setTitle("🔒 Private mode requested but the workstation is offline")
          .setDescription("Power it on or send a standard-mode message. Use `/private-off` to disable persistent Private mode for this channel.")
      ],
    });
    return;
  }

  await interaction.deferReply();

  try {
    const body: Record<string, string | undefined> = { message: text };
    if (privacyOn) body.privacy = "required";
    // Discord has no per-user allowlist: any member of the channel (or any
    // user who can DM the bot) can talk to it, so EVERY Discord surface is
    // a shared context. Personal memory never enters these prompts.
    body.context_scope = "shared";
    const data = await apiFetch("/v1/chat", { method: "POST", body: JSON.stringify(body) });
    const responseText = (data.response as string) ?? "(no response)";

    const embed = new EmbedBuilder()
      .setColor(privacyOn ? PRIVACY_COLOR : STANDARD_COLOR)
      .setDescription(responseText.length > 4000 ? responseText.slice(0, 4000) + "…" : responseText);
    if (privacyOn) embed.setFooter({ text: "🔒 Private mode - local workstation only" });

    // Carry over artifacts created during this turn (images,
    // documents, spreadsheets, meetings). Image artifacts attach as
    // real Discord uploads (via AttachmentBuilder) so they render
    // inline regardless of whether the API has a public URL.
    // Documents/sheets/meetings get an "Open in Canvas" link.
    const artifacts = (data.artifacts as Array<{
      id: string; type: string; renderer: string; title: string; url: string; mime: string | null;
    }> | undefined) ?? [];
    const apiBase = process.env.PUBLIC_API_URL ?? process.env.SC_PUBLIC_BASE_URL ?? "";
    const { loadArtifactBytes, dashboardArtifactUrl } = await import("./artifact-bridge.js");
    const { AttachmentBuilder } = await import("discord.js");
    const extraLines: string[] = [];
    const files: InstanceType<typeof AttachmentBuilder>[] = [];
    let primaryAttachmentName: string | null = null;
    for (const a of artifacts) {
      if (a.renderer === "image" || (a.mime && a.mime.startsWith("image/"))) {
        const bytes = await loadArtifactBytes(a.id);
        if (bytes) {
          const att = new AttachmentBuilder(bytes.buffer, { name: bytes.filename });
          files.push(att);
          if (!primaryAttachmentName) primaryAttachmentName = bytes.filename;
        }
      } else if (a.renderer === "document" || a.renderer === "spreadsheet" || a.renderer === "meeting") {
        const dashUrl = dashboardArtifactUrl(a.id, apiBase);
        const kind = a.renderer === "document" ? "📝 Document"
                   : a.renderer === "spreadsheet" ? "📊 Spreadsheet"
                   : "🎙 Meeting";
        extraLines.push(`${kind} **${a.title}** - [Open in Canvas](${dashUrl})`);
      } else {
        const bytes = await loadArtifactBytes(a.id);
        if (bytes) files.push(new AttachmentBuilder(bytes.buffer, { name: bytes.filename }));
      }
    }
    // Embeds reference attachments via attachment://<filename>; we
    // wire the first image as the embed's primary visual.
    if (primaryAttachmentName) embed.setImage(`attachment://${primaryAttachmentName}`);
    if (extraLines.length > 0) {
      const merged = (embed.data.description ?? "") + "\n\n" + extraLines.join("\n");
      embed.setDescription(merged.length > 4096 ? merged.slice(0, 4093) + "…" : merged);
    }
    await interaction.editReply({ embeds: [embed], files });
  } catch (err) {
    await interaction.editReply(`❌ Error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function handleInteraction(interaction: Interaction): Promise<void> {
  if (!interaction.isChatInputCommand()) return;

  if (interaction.commandName === "private") {
    await handlePrivateMessage(interaction, true);
    return;
  }

  if (interaction.commandName === "private-on") {
    await setChannelPrivacy(interaction.channelId, true);
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(PRIVACY_COLOR)
          .setTitle("🔒 Private mode ON")
          .setDescription("All future messages in this channel route to the local workstation only. Use `/private-off` to revert.")
      ],
    });
    return;
  }

  if (interaction.commandName === "private-off") {
    await setChannelPrivacy(interaction.channelId, false);
    await interaction.reply({
      embeds: [
        new EmbedBuilder()
          .setColor(STANDARD_COLOR)
          .setTitle("Private mode OFF")
          .setDescription("Routing engine may use cloud LLMs in this channel.")
      ],
    });
    return;
  }
}

// Module-scoped reference to the running bot client - captured at
// startup so outbound senders (sendDiscordMessage below, used by the
// Notify workflow node) don't need to spin up their own client.
let botClient: Client | null = null;

/**
 * Start the Discord bot. Soft-skips when DISCORD_BOT_TOKEN /
 * DISCORD_APPLICATION_ID are not configured. Idempotent at the
 * SlashCommands API - re-registering on every restart is supported.
 */
export async function startDiscordBot(): Promise<void> {
  if (!DISCORD_BOT_TOKEN || !DISCORD_APPLICATION_ID) {
    logEvent("info", "discord", "Discord bot skipped - DISCORD_BOT_TOKEN or DISCORD_APPLICATION_ID not configured");
    return;
  }

  // Mint a service token the bot uses to call the local API. The
  // shared signToken() takes no params; tokens carry the configured
  // JWT_EXPIRY and are renewed on every API restart.
  serviceToken = signToken();

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  botClient = client;
  client.once("clientReady", () => {
    setChannelRuntime("discord", "connected", client.user?.tag ?? "logged in");
    logEvent("info", "discord", `Discord bot logged in as ${client.user?.tag ?? "unknown"}`);
  });
  client.on("interactionCreate", (interaction) => {
    handleInteraction(interaction).catch((err) => {
      logEvent("error", "discord", `Interaction handler error: ${err instanceof Error ? err.message : String(err)}`);
    });
  });

  try {
    setChannelRuntime("discord", "connecting", "logging in");
    await registerSlashCommands();
    await client.login(DISCORD_BOT_TOKEN);
  } catch (err) {
    setChannelRuntime("discord", "failed", err instanceof Error ? err.message : String(err));
    logEvent("error", "discord", `Discord bot failed to start: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Send a message to a Discord channel. Used by the Notify workflow
 * node (notify:discord subtype) to fan out workflow milestones.
 *
 * channelId - the Discord channel snowflake (long numeric string).
 *             Visible in the channel link (right-click → Copy ID with
 *             Developer Mode on) or via Server Settings → Integrations.
 *
 * Soft-fails if the bot isn't running (e.g. token not configured) so
 * a notify node doesn't crash the workflow when Discord isn't wired
 * up - the workflow run sees a clear error instead.
 */
export async function sendDiscordMessage(channelId: string, text: string): Promise<void> {
  if (!botClient) {
    throw new Error("Discord bot is not running (DISCORD_BOT_TOKEN / DISCORD_APPLICATION_ID not configured)");
  }
  if (!channelId || typeof channelId !== "string") {
    throw new Error("Discord channel id is required");
  }
  if (!text || typeof text !== "string") {
    throw new Error("Discord message text is required");
  }
  // Hard cap at Discord's 2000-char message limit. Workflow notifications
  // shouldn't be book-length anyway; truncate with an ellipsis if so.
  const safe = text.length > 2000 ? text.slice(0, 1996) + "…" : text;
  // .channels.fetch() resolves the channel by id; .send() posts the
  // message. The channel must be sendable (text channel, or thread
  // the bot has access to). Errors propagate up so the executor can
  // surface them.
  const channel = await botClient.channels.fetch(channelId);
  if (!channel || !channel.isTextBased() || !("send" in channel)) {
    throw new Error(`Discord channel ${channelId} is not a text channel the bot can send to`);
  }
  await (channel as { send: (msg: string) => Promise<unknown> }).send(safe);
}
