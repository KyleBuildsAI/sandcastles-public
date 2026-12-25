/**
 * Channels - the catalog of chat surfaces SandCastles can live on, in the
 * spirit of OpenClaw's channel system (which spans WhatsApp, Telegram, Slack,
 * Discord, Signal, iMessage, Matrix, Teams and more).
 *
 * Telegram, Discord and Web Chat have real bridges today; the rest are
 * cataloged with exact requirements so each can be lit up as credentials or
 * pairing become available. Secrets stay in .env (never in the DB); the
 * channel_configs table only holds the enabled flag and non-secret options.
 */
import { query } from "./db.js";
import { getChannelRuntime, type RuntimeState } from "./channel-runtime.js";

export interface ChannelDef {
  id: string;
  name: string;
  tagline: string;
  implemented: boolean;          // a working bridge exists in this codebase
  envVars: string[];             // env needed to light the bridge up
  optionalEnvVars?: string[];
  requirements: string[];        // what the owner must have/do
  steps: string[];               // setup walkthrough
  note?: string;
}

export const CHANNEL_CATALOG: ChannelDef[] = [
  {
    id: "web", name: "Web Chat", tagline: "The built-in chat in this dashboard.",
    implemented: true, envVars: [], requirements: [],
    steps: [], note: "Always on - this is the dashboard's own Chat category.",
  },
  {
    id: "telegram", name: "Telegram", tagline: "Talk to SandCastles from the Telegram app.",
    implemented: true,
    envVars: ["TELEGRAM_BOT_TOKEN"], optionalEnvVars: ["TELEGRAM_ALLOWED_USER"],
    requirements: ["A Telegram account"],
    steps: [
      "Message @BotFather in Telegram and send /newbot to create a bot",
      "Copy the bot token into TELEGRAM_BOT_TOKEN in .env (and the api service's environment block in docker-compose.yml)",
      "Set TELEGRAM_ALLOWED_USER to your Telegram username so only you can talk to it",
      "Recreate the api container to load the new env, then message your bot",
    ],
  },
  {
    id: "discord", name: "Discord", tagline: "A SandCastles bot in your Discord server.",
    implemented: true,
    envVars: ["DISCORD_BOT_TOKEN", "DISCORD_APPLICATION_ID"], optionalEnvVars: ["DISCORD_GUILD_ID"],
    requirements: ["A Discord account and a server you manage"],
    steps: [
      "Create an application at discord.com/developers, add a Bot, copy its token",
      "Put DISCORD_BOT_TOKEN and DISCORD_APPLICATION_ID in .env AND map them in the api service's environment block in docker-compose.yml (they are not mapped yet)",
      "Invite the bot to your server with the messages scope",
      "Recreate the api container to load the new env",
    ],
  },
  {
    id: "whatsapp", name: "WhatsApp", tagline: "The most popular channel in the OpenClaw world.",
    implemented: false, envVars: [],
    requirements: ["A phone with WhatsApp", "QR pairing (SandCastles runs as a linked device via the Baileys protocol)"],
    steps: [
      "Bridge lands next: it will show a QR code here",
      "Scan it from WhatsApp > Settings > Linked Devices",
      "SandCastles then sends and receives as a linked device - no Meta business account needed",
    ],
  },
  {
    id: "slack", name: "Slack", tagline: "SandCastles in your Slack workspace.",
    implemented: false, envVars: ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"],
    requirements: ["A Slack workspace you can add apps to"],
    steps: [
      "Create an app at api.slack.com/apps, enable Socket Mode (no public URL needed)",
      "Add a bot token (xoxb-) and an app-level token (xapp-) with connections:write",
      "Put both in .env; the bridge activates once they are present",
    ],
  },
  {
    id: "signal", name: "Signal", tagline: "Private messaging with E2E encryption.",
    implemented: false, envVars: [],
    requirements: ["A Signal account", "signal-cli running as a linked device (extra container)"],
    steps: [
      "Requires a signal-cli sidecar container linked to your Signal account",
      "Link it like a desktop device (QR), then the bridge relays messages",
    ],
  },
  {
    id: "imessage", name: "iMessage", tagline: "Blue bubbles, via a Mac on your network.",
    implemented: false, envVars: ["BLUEBUBBLES_URL", "BLUEBUBBLES_PASSWORD"],
    requirements: ["An always-on Mac running the BlueBubbles server"],
    steps: [
      "Install BlueBubbles server on a Mac signed into iMessage",
      "Point BLUEBUBBLES_URL and BLUEBUBBLES_PASSWORD at it; the bridge uses its REST API",
    ],
  },
  {
    id: "matrix", name: "Matrix", tagline: "Open-protocol, self-hosted friendly.",
    implemented: false, envVars: ["MATRIX_HOMESERVER", "MATRIX_ACCESS_TOKEN"],
    requirements: ["A Matrix account (any homeserver, e.g. matrix.org or self-hosted)"],
    steps: ["Create a dedicated Matrix user for the bot", "Set the homeserver URL and an access token in .env"],
  },
  {
    id: "teams", name: "Microsoft Teams", tagline: "For the office side of life.",
    implemented: false, envVars: ["TEAMS_APP_ID", "TEAMS_APP_PASSWORD"],
    requirements: ["A Microsoft 365 tenant and an Azure bot registration"],
    steps: ["Register a bot in Azure, note the app id and password", "Add both to .env; heavier setup than the others"],
  },
  {
    id: "googlechat", name: "Google Chat", tagline: "Chat spaces on your Google account.",
    implemented: false, envVars: ["GOOGLE_CHAT_CREDENTIALS"],
    requirements: ["A Google Cloud project with the Chat API enabled"],
    steps: ["Create a Chat app in Google Cloud console", "Store its service-account credentials and add the app to a space"],
  },
  {
    id: "email", name: "Email", tagline: "Send SandCastles an email, get a reply.",
    implemented: false, envVars: [],
    requirements: ["Gmail app password (already configured on this box for outbound mail)"],
    steps: ["Outbound email already works via the email tools", "The inbound loop (poll inbox, reply in thread) is the missing piece"],
    note: "Half-way there: outbound exists, inbound bridge pending.",
  },
];

export type ChannelStatus = "connected" | "needs_setup" | "planned";

export interface ChannelLogError { at: string; message: string; level: string }

export interface ChannelWithStatus extends ChannelDef {
  status: ChannelStatus;
  enabled: boolean;
  env_present: string[];
  env_missing: string[];
  // Live health (this process): whether the bridge is actually connected now.
  runtime: RuntimeState | null;
  runtime_detail: string;
  runtime_since: string | null;
  error_count_24h: number;
  last_error: ChannelLogError | null;
}

// One grouped query for all channels' recent error/warn counts, so the list
// endpoint stays a single round-trip. Keyed by log component == channel id.
async function recentErrorSummary(): Promise<Map<string, { count: number; last: ChannelLogError | null }>> {
  const out = new Map<string, { count: number; last: ChannelLogError | null }>();
  try {
    const ids = CHANNEL_CATALOG.filter((c) => c.implemented && c.id !== "web").map((c) => c.id);
    if (ids.length === 0) return out;
    const r = await query<{ component: string; n: number; last_at: string; last_msg: string; last_level: string }>(
      `SELECT component,
              count(*)::int AS n,
              max(created_at) AS last_at,
              (array_agg(message ORDER BY created_at DESC))[1] AS last_msg,
              (array_agg(level ORDER BY created_at DESC))[1] AS last_level
         FROM log_entries
        WHERE component = ANY($1) AND level IN ('error', 'warn')
          AND created_at > now() - interval '24 hours'
        GROUP BY component`,
      [ids],
    );
    for (const row of r.rows) {
      out.set(row.component, { count: row.n, last: { at: row.last_at, message: row.last_msg, level: row.last_level } });
    }
  } catch { /* log_entries not ready - no error data, not fatal */ }
  return out;
}

export async function getChannelsWithStatus(): Promise<ChannelWithStatus[]> {
  const cfg = await query<{ id: string; enabled: boolean }>("SELECT id, enabled FROM channel_configs")
    .catch(() => ({ rows: [] as Array<{ id: string; enabled: boolean }> }));
  const enabledMap = new Map(cfg.rows.map((r) => [r.id, r.enabled]));
  const errors = await recentErrorSummary();

  return CHANNEL_CATALOG.map((c) => {
    const present = c.envVars.filter((v) => (process.env[v] ?? "").trim().length > 0);
    const missing = c.envVars.filter((v) => !(process.env[v] ?? "").trim());
    const configured = c.envVars.length === 0 || missing.length === 0;
    const status: ChannelStatus = !c.implemented ? "planned" : configured ? "connected" : "needs_setup";
    const rt = getChannelRuntime(c.id);
    const err = errors.get(c.id);
    // Web Chat is always live (it's this dashboard); give it a synthetic runtime.
    const runtime: RuntimeState | null = c.id === "web" ? "connected" : rt?.state ?? null;
    return {
      ...c,
      status,
      enabled: enabledMap.get(c.id) ?? true,
      env_present: present,
      env_missing: missing,
      runtime,
      runtime_detail: c.id === "web" ? "dashboard chat" : rt?.detail ?? "",
      runtime_since: rt?.since ?? null,
      error_count_24h: err?.count ?? 0,
      last_error: err?.last ?? null,
    };
  });
}

/** Deep diagnostics for one channel: recent log lines + tailored troubleshooting. */
export async function channelDiagnostics(id: string): Promise<{
  id: string;
  logs: ChannelLogError[];
  troubleshooting: string[];
} | null> {
  const def = CHANNEL_CATALOG.find((c) => c.id === id);
  if (!def) return null;

  let logs: ChannelLogError[] = [];
  try {
    const r = await query<{ created_at: string; message: string; level: string }>(
      `SELECT created_at, message, level FROM log_entries
        WHERE component = $1 AND level IN ('error', 'warn', 'info')
        ORDER BY created_at DESC LIMIT 25`,
      [id],
    );
    logs = r.rows.map((row) => ({ at: row.created_at, message: row.message, level: row.level }));
  } catch { /* no logs */ }

  const rt = getChannelRuntime(id);
  const tips: string[] = [];
  if (!def.implemented) {
    tips.push("This channel is on the roadmap - no bridge is running yet. See its setup steps for what it will need.");
  } else if (id !== "web") {
    const missing = def.envVars.filter((v) => !(process.env[v] ?? "").trim());
    if (missing.length > 0) tips.push(`Set the missing environment variable(s): ${missing.join(", ")}, then recreate the api container.`);
    if (rt?.state === "failed") tips.push(`The bridge failed to start this session: ${rt.detail}. Check the token is valid and not revoked.`);
    if (rt?.state === "connecting") tips.push("The bridge is still connecting. If it never reaches Connected, the token is likely wrong or the network is blocked.");
    if (!rt && missing.length === 0) tips.push("The token is present but the bridge is not running in this process. Toggle the channel off and on, or restart the api container.");
    if (id === "telegram") tips.push("Message @BotFather to confirm the token, and check TELEGRAM_ALLOWED_USER matches your exact @username (case-insensitive).");
    if (id === "discord") tips.push("Confirm the bot is invited to your server and DISCORD_APPLICATION_ID matches the token's application.");
  }
  if (tips.length === 0) tips.push("No issues detected. This channel looks healthy.");

  return { id, logs, troubleshooting: tips };
}

/** Boot gate for the real bridges: token present AND not switched off. */
export async function isChannelEnabled(id: string): Promise<boolean> {
  try {
    const r = await query<{ enabled: boolean }>("SELECT enabled FROM channel_configs WHERE id = $1", [id]);
    return r.rows[0]?.enabled ?? true;
  } catch {
    return true; // table missing (fresh boot before migration) - don't block bridges
  }
}

export async function setChannelEnabled(id: string, enabled: boolean): Promise<void> {
  await query(
    `INSERT INTO channel_configs (id, enabled) VALUES ($1, $2)
     ON CONFLICT (id) DO UPDATE SET enabled = $2, updated_at = NOW()`,
    [id, enabled],
  );
}
