import { Telegraf } from "telegraf";
import { WebSocket } from "ws";
import { signToken } from "./auth.js";
import { query } from "./db.js";
import { config } from "./config/env.js";
import { logEvent } from "./observability/logger.js";
import { setChannelRuntime } from "./channel-runtime.js";
import { isValidSlug } from "./validation.js";

// L1: Telegraf type augmentation for setMessageReaction (Bot API 7.0+).
// This avoids `as unknown as { ... }` casts in the reaction helpers.
declare module "telegraf" {
  interface Telegram {
    setMessageReaction(chatId: number, messageId: number, reaction: Array<{ type: string; emoji: string }>): Promise<boolean>;
  }
}

const TELEGRAM_BOT_TOKEN = config.TELEGRAM_BOT_TOKEN ?? "";
const TELEGRAM_ALLOWED_USER = process.env.TELEGRAM_ALLOWED_USER ?? "";
const API_BASE = "http://localhost:3000";

// H7: Cap Maps at 100 entries to prevent unbounded growth.
const MAX_CHAT_ENTRIES = 100;
const chatConversations = new Map<string, string>();
function capMap<K, V>(m: Map<K, V>): void {
  while (m.size > MAX_CHAT_ENTRIES) {
    const firstKey = m.keys().next().value;
    if (firstKey !== undefined) m.delete(firstKey); else break;
  }
}

// Per-chat preferences (in-memory only - resets on restart by design)
interface ChatPreferences {
  preferredAssistant?: string; // assistant slug
  preferredModel?: string;     // model name
  preferredProject?: string;   // project slug
}
const chatPreferences = new Map<string, ChatPreferences>();
function getPrefs(chatId: string): ChatPreferences {
  let p = chatPreferences.get(chatId);
  if (!p) { p = {}; chatPreferences.set(chatId, p); capMap(chatPreferences); }
  return p;
}

// Privacy state per chat is PERSISTED (Migration 042). The persisted
// flag survives bot restarts so /private_on doesn't quietly reset.
// In-memory cache mirrors the row so /private and free-text don't hit
// PG on every message - DB write happens only on toggle.
const chatPrivacyCache = new Map<string, boolean>();
async function loadChatPrivacy(chatId: string): Promise<boolean> {
  const cached = chatPrivacyCache.get(chatId);
  if (cached !== undefined) return cached;
  try {
    const { rows } = await query<{ privacy_required: boolean }>(
      "SELECT privacy_required FROM telegram_chat_state WHERE chat_id = $1",
      [Number(chatId)]
    );
    const on = rows[0]?.privacy_required ?? false;
    chatPrivacyCache.set(chatId, on);
    return on;
  } catch {
    return false;
  }
}
async function setChatPrivacy(chatId: string, on: boolean): Promise<void> {
  chatPrivacyCache.set(chatId, on);
  try {
    await query(
      `INSERT INTO telegram_chat_state (chat_id, privacy_required, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (chat_id) DO UPDATE SET privacy_required = EXCLUDED.privacy_required, updated_at = NOW()`,
      [Number(chatId), on]
    );
  } catch (err) {
    logEvent("warn", "telegram", `Failed to persist chat privacy: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Quick reach-test for the workstation. If Private mode is requested
// but the workstation is offline, the bot replies with a clean error
// instead of letting the chat route hang or fall through to cloud.
async function isWorkstationAvailable(): Promise<boolean> {
  try {
    const data = await apiFetch("/v1/workstation/status");
    return data.available === true;
  } catch {
    return false;
  }
}

let serviceToken = "";
const validSlugs = new Set<string>();

function formatForTelegram(text: string): string[] {
  const MAX_LEN = 4096;
  if (text.length <= MAX_LEN) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= MAX_LEN) { chunks.push(remaining); break; }
    let splitAt = remaining.lastIndexOf("\n\n", MAX_LEN);
    if (splitAt < MAX_LEN / 2) splitAt = remaining.lastIndexOf("\n", MAX_LEN);
    if (splitAt < MAX_LEN / 2) splitAt = remaining.lastIndexOf(". ", MAX_LEN);
    if (splitAt < MAX_LEN / 2) splitAt = MAX_LEN;
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).trimStart();
  }
  return chunks;
}

function parseProject(text: string): { project: string | undefined; cleanText: string } {
  const match = text.match(/^#(\S+)\s+([\s\S]+)/);
  if (match) return { project: match[1], cleanText: match[2] };
  return { project: undefined, cleanText: text };
}

function parseAssistant(text: string): { assistant: string; cleanText: string } {
  const match = text.match(/^@(\S+)\s+([\s\S]+)/);
  if (match && isValidSlug(match[1]) && validSlugs.has(match[1])) {
    return { assistant: match[1], cleanText: match[2] };
  }
  return { assistant: "concierge", cleanText: text };
}

async function apiFetch(path: string, options?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${serviceToken}`,
      ...((options?.headers as Record<string, string>) ?? {}),
    },
  });
  return res.json() as Promise<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// MarkdownV2 escape helpers and builders
// ---------------------------------------------------------------------------
// Telegram MarkdownV2 reserves a long list of characters that must be escaped
// in any plain-text segment. These helpers escape on the way in so callers can
// compose structured messages without worrying about it.
const MD_ESCAPE = /([_*\[\]()~`>#+\-=|{}.!\\])/g;

function escapeMarkdown(text: string): string {
  return text.replace(MD_ESCAPE, "\\$1");
}

function bold(text: string): string { return `*${escapeMarkdown(text)}*`; }
function italic(text: string): string { return `_${escapeMarkdown(text)}_`; }
function code(text: string): string {
  return `\`${text.replace(/[`\\]/g, "\\$&")}\``;
}
function codeBlock(text: string, lang = ""): string {
  const escaped = text.replace(/[`\\]/g, "\\$&");
  return `\`\`\`${lang}\n${escaped}\n\`\`\``;
}
function link(text: string, url: string): string {
  return `[${escapeMarkdown(text)}](${url.replace(/[)\\]/g, "\\$&")})`;
}

// ---------------------------------------------------------------------------
// Reactions and typing helpers (Bot API 7.0+ - telegraf passes through)
// ---------------------------------------------------------------------------
// All wrapped in try/catch - reactions are visual sugar; if a chat doesn't
// support them or the API rate-limits, we silently ignore. Same for typing.
// `setMessageReaction` exists on telegraf 4.16.3 but the .d.ts may lag -
// cast to any rather than fight the types.
type TgReactCtx = {
  chat?: { id: number };
  message?: { message_id: number };
  telegram: Telegraf["telegram"];
};

// L1: Reaction helpers now use the augmented Telegram interface directly.
async function reactSeen(ctx: TgReactCtx): Promise<void> {
  if (!ctx.chat || !ctx.message) return;
  try {
    await ctx.telegram.setMessageReaction(ctx.chat.id, ctx.message.message_id, [{ type: "emoji", emoji: "👀" }]);
  } catch { /* fire-and-forget: unsupported chat / rate limit */ }
}

async function reactDone(telegram: Telegraf["telegram"], chatId: number, messageId: number): Promise<void> {
  try {
    await telegram.setMessageReaction(chatId, messageId, [{ type: "emoji", emoji: "✅" }]);
  } catch { /* fire-and-forget: ignore */ }
}

async function reactFailed(telegram: Telegraf["telegram"], chatId: number, messageId: number): Promise<void> {
  try {
    await telegram.setMessageReaction(chatId, messageId, [{ type: "emoji", emoji: "❌" }]);
  } catch { /* fire-and-forget: ignore */ }
}

// Typing indicator that auto-refreshes every 4 seconds until the wrapped fn
// resolves or rejects. Telegram clears the indicator after ~5s, so we ping
// just inside that window to keep it visible during long waits.
function withTyping<T>(
  ctx: { telegram: Telegraf["telegram"]; chat?: { id: number } },
  fn: () => Promise<T>
): Promise<T> {
  if (!ctx.chat) return fn();
  const chatId = ctx.chat.id;
  let cancelled = false;
  const sendTyping = () => {
    if (cancelled) return;
    ctx.telegram.sendChatAction(chatId, "typing").catch(() => {});
  };
  sendTyping();
  const interval = setInterval(sendTyping, 4000);
  return fn().finally(() => {
    cancelled = true;
    clearInterval(interval);
  });
}

export async function startTelegramBot(): Promise<void> {
  if (!TELEGRAM_BOT_TOKEN) {
    console.log(JSON.stringify({ timestamp: new Date().toISOString(), msg: "Telegram bot disabled (no TELEGRAM_BOT_TOKEN)" }));
    return;
  }

  try {
    serviceToken = signToken();
  } catch {
    // fire-and-forget
    console.log(JSON.stringify({ timestamp: new Date().toISOString(), msg: "Telegram bot disabled (JWT_SECRET not set)" }));
    return;
  }

  // Load valid assistant slugs
  try {
    const result = await query<{ slug: string }>("SELECT slug FROM assistants");
    for (const row of result.rows) validSlugs.add(row.slug);
  } catch { /* DB may not be ready yet */ }

  const bot = new Telegraf(TELEGRAM_BOT_TOKEN);

  // Access control: only allow the configured Telegram user
  if (TELEGRAM_ALLOWED_USER) {
    bot.use((ctx, next) => {
      const username = ctx.from?.username?.toLowerCase();
      if (username !== TELEGRAM_ALLOWED_USER.toLowerCase()) {
        logEvent("warn", "telegram", `Rejected message from unauthorized user: @${username ?? "unknown"} (ID: ${ctx.from?.id})`, {});
        return; // Silently ignore - don't reveal the bot exists to strangers
      }
      return next();
    });
  }

  // Register commands
  bot.telegram.setMyCommands([
    { command: "start", description: "Welcome and usage" },
    { command: "ask", description: "Ask a question" },
    { command: "task", description: "Run an orchestrated task" },
    { command: "status", description: "System health" },
    { command: "assistants", description: "List assistants" },
    { command: "assistant", description: "Switch default assistant for this chat" },
    { command: "model", description: "Switch default model for this chat" },
    { command: "project", description: "Switch project context" },
    { command: "history", description: "Recent tasks" },
    { command: "skills", description: "List skills" },
    { command: "schedule", description: "Upcoming scheduled tasks" },
    { command: "report", description: "Latest weekly report" },
    { command: "cost", description: "Today's cost summary" },
    { command: "metrics", description: "Today's performance metrics" },
    { command: "experiments", description: "Active A/B experiments" },
    { command: "projects", description: "List projects" },
    { command: "help", description: "Show usage" },
  ]).catch(() => {});

  // Owner chat ID for notifications
  let ownerChatId: string | null = null;
  bot.use((ctx, next) => {
    if (ctx.chat && !ownerChatId) ownerChatId = ctx.chat.id.toString();
    return next();
  });

  // /start and /help - MarkdownV2 formatted reference card.
  // Note: em-dash (-) is NOT a MarkdownV2 reserved character so it needs no
  // escape. Hyphen (-) IS reserved, hence `multi\\-step`. The literal text
  // segments use escapeMarkdown() to handle apostrophes, periods, parens, etc.
  const helpText = [
    bold("SandCastles Telegram Bot"),
    "",
    escapeMarkdown("Just type a message - I'll respond using the default assistant."),
    "",
    bold("Prefixes"),
    `${code("@coder")} ${escapeMarkdown("<prompt>")} - switch assistant inline`,
    `${code("#project-slug")} ${escapeMarkdown("<prompt>")} - tag a project`,
    "",
    bold("Quick commands"),
    `${code("/ask")} ${escapeMarkdown("<prompt>")} - single chat reply`,
    `${code("/task")} ${escapeMarkdown("<prompt>")} - orchestrated multi\\-step task`,
    `${code("/synthesize")} ${escapeMarkdown("<task>")} - draft a workflow for approval`,
    `${code("/private")} ${escapeMarkdown("<prompt>")} - one\\-shot Private mode \\(local workstation only\\)`,
    `${code("/private_on")} - flip Private mode on persistently`,
    `${code("/private_off")} - flip Private mode off`,
    "",
    bold("Selection"),
    `${code("/assistant")} - pick the default assistant for this chat`,
    `${code("/model")} - pick the default model for this chat`,
    `${code("/project")} - pick the project context`,
    "",
    bold("Browse"),
    `${code("/history")} - recent tasks`,
    `${code("/skills")} - list skills`,
    `${code("/assistants")} - list assistants`,
    `${code("/projects")} - list projects`,
    `${code("/schedule")} - upcoming scheduled tasks`,
    `${code("/report")} - latest weekly report`,
    "",
    bold("System"),
    `${code("/status")} - health`,
    `${code("/cost")} - today's spend`,
    `${code("/metrics")} - today's metrics`,
    `${code("/experiments")} - active experiments`,
    `${code("/help")} - this message`,
  ].join("\n");

  bot.command("start", (ctx) => ctx.reply(helpText, { parse_mode: "MarkdownV2" }));
  bot.command("help", (ctx) => ctx.reply(helpText, { parse_mode: "MarkdownV2" }));

  // /status
  bot.command("status", async (ctx) => {
    try {
      const data = await apiFetch("/v1/status");
      const h = data.health as Record<string, string>;
      const t = data.tasks as Record<string, number>;
      const text = `System Status:
${h.database === "ok" ? "✅" : "❌"} Database
${h.redis === "ok" ? "✅" : "❌"} Redis
${h.llm === "ok" ? "✅" : "❌"} LLM

Tasks: ${t.active} active, ${t.completed_today} today, ${t.total} total
Assistants: ${data.assistants} | Skills: ${data.skills} | Tools: ${data.tools}`;
      await ctx.reply(text);
    } catch (err) {
      await ctx.reply("❌ Error fetching status");
    }
  });

  // /assistants
  bot.command("assistants", async (ctx) => {
    try {
      const data = await apiFetch("/v1/assistants");
      const assistants = (data.assistants as Array<{ slug: string; name: string; model: string; is_default: boolean }>);
      const lines = assistants.map((a) =>
        `${a.is_default ? "⭐" : "  "} @${a.slug} - ${a.name} (${a.model})`
      );
      await ctx.reply(`Available Assistants:\n\n${lines.join("\n")}\n\nUse @slug before your message to select.`);
    } catch {
      // fire-and-forget
      await ctx.reply("❌ Error fetching assistants");
    }
  });

  // /cost
  bot.command("cost", async (ctx) => {
    try {
      const data = await apiFetch("/v1/cost?period=day") as Record<string, unknown>;
      const byModel = (data.by_model as Array<Record<string, unknown>>) ?? [];
      const alerts = data.alerts as Record<string, Record<string, number>>;
      const lines = [`\u{1F4B0} Today: $${Number(data.total_cost).toFixed(4)} (${data.call_count} calls)`];
      if (alerts) lines.push(`\u{1F4CA} Month: $${alerts.monthly.current.toFixed(4)} / $${alerts.monthly.threshold.toFixed(2)}`);
      if (byModel.length > 0) {
        lines.push("\nTop models:");
        for (const m of byModel.slice(0, 3)) lines.push(`  ${m.model}: $${Number(m.cost).toFixed(4)} (${m.calls} calls)`);
      }
      await ctx.reply(lines.join("\n"));
    } catch { await ctx.reply("\u274C Error fetching cost"); }
  });

  // /metrics
  bot.command("metrics", async (ctx) => {
    try {
      const data = await apiFetch("/v1/metrics?period=day") as {
        tasks: { total: number; success_rate: number; avg_latency_ms: number };
        cost: { total_usd: number; avg_per_task: number };
        errors: { total: number; by_component: Record<string, number> };
      };
      const t = data.tasks;
      const c = data.cost;
      const errComps = Object.entries(data.errors.by_component).map(([k, v]) => `${k}: ${v}`).join(", ");
      const text = `\u{1F4CA} Today's Metrics\nTasks: ${t.total} (${t.success_rate}% success)\nCost: $${c.total_usd.toFixed(2)} (avg $${c.avg_per_task.toFixed(4)}/task)\nAvg latency: ${t.avg_latency_ms > 0 ? (t.avg_latency_ms / 1000).toFixed(1) + "s" : "N/A"}\nErrors: ${data.errors.total}${errComps ? ` (${errComps})` : ""}`;
      await ctx.reply(text);
    } catch { await ctx.reply("\u274C Error fetching metrics"); }
  });

  // /experiments
  bot.command("experiments", async (ctx) => {
    try {
      const data = await apiFetch("/v1/experiments?status=running") as { experiments: Array<{ name: string; experiment_type: string; target: string; status: string }> };
      if (!data.experiments?.length) { await ctx.reply("No active experiments."); return; }
      const msg = "Active Experiments:\n\n" +
        data.experiments.map((e, i) => `${i + 1}. "${e.name}" (${e.experiment_type})\n   Target: ${e.target}\n   Status: ${e.status}`).join("\n\n");
      await ctx.reply(msg);
    } catch { await ctx.reply("\u274C Error fetching experiments"); }
  });

  // /projects
  bot.command("projects", async (ctx) => {
    try {
      const data = await apiFetch("/v1/projects") as { projects: Array<{ slug: string; name: string }> };
      if (data.projects.length === 0) { await ctx.reply("No projects. Create one in the dashboard."); return; }
      const lines = data.projects.map((p) => `  #${p.slug} - ${p.name}`);
      await ctx.reply(`Projects:\n\n${lines.join("\n")}\n\nUse #slug before a message to tag it.`);
    } catch { await ctx.reply("\u274C Error fetching projects"); }
  });

  // -------------------------------------------------------------------------
  // New commands (v1.1.0 step 9)
  // -------------------------------------------------------------------------

  // /assistant - picker keyboard. Tap a button → set chat preference.
  bot.command("assistant", async (ctx) => {
    await reactSeen(ctx);
    try {
      const data = await apiFetch("/v1/assistants") as {
        assistants: Array<{ slug: string; name: string; enabled: boolean; is_default: boolean }>;
      };
      const enabled = data.assistants.filter((a) => a.enabled);
      if (enabled.length === 0) { await ctx.reply("No enabled assistants."); return; }
      const rows: Array<Array<{ text: string; callback_data: string }>> = [];
      for (let i = 0; i < enabled.length; i += 2) {
        rows.push(enabled.slice(i, i + 2).map((a) => ({
          text: `${a.is_default ? "⭐ " : ""}${a.name}`,
          callback_data: `set_assistant:${a.slug}`,
        })));
      }
      const current = getPrefs(ctx.chat.id.toString()).preferredAssistant ?? "(default)";
      await ctx.reply(`Current: ${current}\n\nPick an assistant:`, {
        reply_markup: { inline_keyboard: rows },
      });
    } catch (err) {
      await ctx.reply("❌ Error fetching assistants: " + (err instanceof Error ? err.message : String(err)));
    }
  });

  // /model - picker keyboard for the model registry
  bot.command("model", async (ctx) => {
    await reactSeen(ctx);
    try {
      const data = await apiFetch("/v1/models") as {
        models: Array<{ name: string; tier?: string }>;
      };
      const models = data.models ?? [];
      if (models.length === 0) { await ctx.reply("No models registered."); return; }
      const rows: Array<Array<{ text: string; callback_data: string }>> = [];
      for (let i = 0; i < models.length; i += 2) {
        rows.push(models.slice(i, i + 2).map((m) => ({
          text: m.tier ? `${m.name} (${m.tier})` : m.name,
          callback_data: `set_model:${m.name}`,
        })));
      }
      const current = getPrefs(ctx.chat.id.toString()).preferredModel ?? "(routed)";
      await ctx.reply(`Current: ${current}\n\nPick a model:`, {
        reply_markup: { inline_keyboard: rows },
      });
    } catch (err) {
      await ctx.reply("❌ Error fetching models: " + (err instanceof Error ? err.message : String(err)));
    }
  });

  // /project - picker keyboard with a (none) button to clear
  bot.command("project", async (ctx) => {
    await reactSeen(ctx);
    try {
      const data = await apiFetch("/v1/projects") as {
        projects: Array<{ slug: string; name: string }>;
      };
      const projects = data.projects ?? [];
      const rows: Array<Array<{ text: string; callback_data: string }>> = [];
      for (let i = 0; i < projects.length; i += 2) {
        rows.push(projects.slice(i, i + 2).map((p) => ({
          text: p.name,
          callback_data: `set_project:${p.slug}`,
        })));
      }
      // Always include a (none) button to clear the preference
      rows.push([{ text: "(none)", callback_data: "set_project:_none" }]);
      const current = getPrefs(ctx.chat.id.toString()).preferredProject ?? "(none)";
      await ctx.reply(`Current: ${current}\n\nPick a project:`, {
        reply_markup: { inline_keyboard: rows },
      });
    } catch (err) {
      await ctx.reply("❌ Error fetching projects: " + (err instanceof Error ? err.message : String(err)));
    }
  });

  // /history - recent tasks list. Note: /v1/tasks returns objects with the
  // user prompt under `message`, NOT `input_message` as some other places use.
  bot.command("history", async (ctx) => {
    await reactSeen(ctx);
    try {
      const data = await apiFetch("/v1/tasks?limit=10") as {
        tasks: Array<{ id: string; status: string; message: string | null; created_at: string }>;
      };
      const tasks = data.tasks ?? [];
      if (tasks.length === 0) { await ctx.reply("No recent tasks."); return; }
      const lines = tasks.slice(0, 10).map((t) => {
        const icon = t.status === "completed" ? "✅" : t.status === "failed" ? "❌" : "⏳";
        const raw = (t.message ?? "").replace(/\n/g, " ");
        const preview = raw.slice(0, 60);
        return `${icon} ${preview}${raw.length > 60 ? "..." : ""}`;
      });
      const msg = `${bold("Recent tasks")}\n\n${lines.map(escapeMarkdown).join("\n")}`;
      await ctx.reply(msg, { parse_mode: "MarkdownV2" });
    } catch (err) {
      await ctx.reply("❌ Error fetching history: " + (err instanceof Error ? err.message : String(err)));
    }
  });

  // /skills - list skills with bold name + italic category + monospace slug
  bot.command("skills", async (ctx) => {
    await reactSeen(ctx);
    try {
      const data = await apiFetch("/v1/skills") as {
        skills: Array<{ slug: string; name: string; category: string | null }>;
      };
      const skills = data.skills ?? [];
      if (skills.length === 0) { await ctx.reply("No skills."); return; }
      const lines = skills.map((s) => {
        const cat = s.category ? ` ${italic(`(${s.category})`)}` : "";
        return `• ${bold(s.name)}${cat}\n  ${code(s.slug)}`;
      });
      const msg = `${bold("Skills")}\n\n${lines.join("\n")}`;
      await ctx.reply(msg, { parse_mode: "MarkdownV2" });
    } catch (err) {
      await ctx.reply("❌ Error fetching skills: " + (err instanceof Error ? err.message : String(err)));
    }
  });

  // /schedule - list enabled schedules with cron + next-run
  bot.command("schedule", async (ctx) => {
    await reactSeen(ctx);
    try {
      const data = await apiFetch("/v1/schedules?enabled=true") as {
        schedules: Array<{ name: string; cron: string; next_run_at: string | null; last_run_at: string | null; enabled: boolean }>;
      };
      // Defensive client-side filter - the route may or may not honor the query param
      const schedules = (data.schedules ?? []).filter((s) => s.enabled !== false);
      if (schedules.length === 0) { await ctx.reply("No enabled schedules."); return; }
      const lines = schedules.map((s) => {
        const next = s.next_run_at ? new Date(s.next_run_at).toLocaleString() : "-";
        return `${bold(s.name)}\n${italic("cron:")} ${code(s.cron)}\n${italic("next:")} ${escapeMarkdown(next)}`;
      });
      await ctx.reply(`${bold("Upcoming schedules")}\n\n${lines.join("\n\n")}`, { parse_mode: "MarkdownV2" });
    } catch (err) {
      await ctx.reply("❌ Error fetching schedules: " + (err instanceof Error ? err.message : String(err)));
    }
  });

  // /report - latest weekly report summary
  bot.command("report", async (ctx) => {
    await reactSeen(ctx);
    try {
      const data = await apiFetch("/v1/reports?limit=1") as {
        reports: Array<{ id: string; period_start: string; period_end: string; summary: string }>;
      };
      const reports = data.reports ?? [];
      if (reports.length === 0) { await ctx.reply("No reports yet."); return; }
      const r = reports[0];
      const fmtDate = (d: string) => new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric" });
      const range = `${fmtDate(r.period_start)} - ${fmtDate(r.period_end)}`;
      const msg = `${bold(`Weekly Report (${range})`)}\n\n${escapeMarkdown((r.summary ?? "").slice(0, 3000))}`;
      await ctx.reply(msg, { parse_mode: "MarkdownV2" });
    } catch (err) {
      await ctx.reply("❌ Error fetching report: " + (err instanceof Error ? err.message : String(err)));
    }
  });

  // /ask
  bot.command("ask", async (ctx) => {
    const text = ctx.message.text.replace(/^\/ask\s*/, "").trim();
    if (!text) { await ctx.reply("Usage: /ask <question>"); return; }
    await handleChat(ctx, text);
  });

  // /private <message> - one-shot Private mode for a single message,
  // independent of the chat's persistent privacy state.
  bot.command("private", async (ctx) => {
    const text = ctx.message.text.replace(/^\/private\s*/, "").trim();
    if (!text) {
      const chatId = ctx.chat.id.toString();
      const on = await loadChatPrivacy(chatId);
      await ctx.reply(`Usage: /private <message>\nCurrent persistent state: ${on ? "🔒 Private" : "Standard"}\nUse /private_on or /private_off to flip the persistent state.`);
      return;
    }
    await handleChat(ctx, text, { oneShotPrivate: true });
  });

  // /private_on - flip persistent privacy on for this chat.
  bot.command("private_on", async (ctx) => {
    const chatId = ctx.chat.id.toString();
    await setChatPrivacy(chatId, true);
    await ctx.reply("🔒 Private mode ON for this chat. All future messages route to the local workstation only. Use /private_off to revert.");
  });

  // /private_off - flip persistent privacy off for this chat.
  bot.command("private_off", async (ctx) => {
    const chatId = ctx.chat.id.toString();
    await setChatPrivacy(chatId, false);
    await ctx.reply("Private mode OFF for this chat. Routing engine may use cloud LLMs.");
  });

  // /task - Chapter 30 four-message-budget driver.
  // Slot 1 = the status message we're about to post. We seed it with
  // a "Planning…" line and the lifecycle module then edits it in place
  // via editTodoSlot1 (emoji indicators) and finalizeSlot1 (final
  // checkmarks + cost/duration footer). Output lands in Slot 3.
  // Permission prompts (Slot 2) and follow-ups (Slot 4) are added by
  // the orchestrator-driven WS hooks once those land - for now the
  // /task command path uses the status + output slots only.
  bot.command("task", async (ctx) => {
    await reactSeen(ctx);
    const text = ctx.message.text.replace(/^\/task\s*/, "").trim();
    if (!text) { await ctx.reply("Usage: /task <description>"); return; }

    const originalMsgId = ctx.message.message_id;
    const lifecycle = await import("./telegram-lifecycle.js");
    const startedAt = Date.now();

    // Seed the status message ourselves rather than going through
    // postPlanSlot1 - the bot's /task path doesn't have a Plan Card
    // yet (Plan Card is for the Web UI's pre-execute approval flow).
    // We still want Slot 1's edit throttling + emoji indicators, so
    // we register the message id with the lifecycle module manually.
    const statusMsg = await ctx.reply("⏳ Planning…", { reply_to_message_id: originalMsgId } as never);

    try {
      const taskData = await apiFetch("/v1/tasks", {
        method: "POST",
        body: JSON.stringify({ message: text }),
      });
      const taskId = taskData.task_id as string;

      // Hand the seeded message to the lifecycle module by directly
      // populating its in-memory state. This is the integration seam
      // the lifecycle module exposes: any caller that already has a
      // posted message can register it as Slot 1 and then drive
      // editTodoSlot1 / finalizeSlot1 against it.
      lifecycle._registerExternalSlot1?.(taskId, ctx.chat.id, statusMsg.message_id);
      // Register the chat→task mapping so the in-process WS
      // subscribers (Slot 2 permission prompts, Slot 4 followups)
      // know where to post when their events fire mid-execution.
      lifecycle.registerTaskChat?.(taskId, ctx.chat.id);

      let elapsed = 0;
      const maxWait = 300000;
      const interval = 3000;

      while (elapsed < maxWait) {
        await new Promise((r) => setTimeout(r, interval));
        elapsed += interval;

        const poll = await apiFetch(`/v1/tasks/${taskId}`);

        if (poll.status === "completed") {
          const result = (poll.result as string) ?? "Done";
          await reactDone(ctx.telegram, ctx.chat.id, originalMsgId);

          const subtasksFinal = (poll.subtasks as Array<{ key: string; description?: string; status: string }>) ?? [];
          const stepDescs = subtasksFinal.map((s) => ({ description: s.description ?? s.key }));
          const durationSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
          const costUsd = Number((poll as Record<string, unknown>).cost_usd ?? 0);

          // Slot 1 finalize: checkmarks + cost/duration footer.
          await lifecycle.finalizeSlot1(ctx.telegram, taskId, stepDescs, durationSec, costUsd);

          // Slot 3 output: §A.6 long-body fallback ships the full
          // body as a Markdown attachment. Headline/tldr split is
          // inferred from the result - first line is the headline,
          // first two sentences are the tldr.
          const firstLine = result.split("\n")[0] ?? "Task complete";
          const tldr = result.split(".").slice(0, 2).join(".").slice(0, 240) + (result.length > 240 ? "…" : "");
          await lifecycle.postOutputSlot3(ctx.telegram, taskId, ctx.chat.id, {
            headline: firstLine.slice(0, 120),
            tldr,
            body: result,
          });
          lifecycle.clearTaskState(taskId);
          lifecycle.unregisterTaskChat?.(taskId);
          return;
        }

        if (poll.status === "failed") {
          const err = ((poll.error_details as Record<string, string>)?.error) ?? "Unknown error";
          await reactFailed(ctx.telegram, ctx.chat.id, originalMsgId);
          // Reuse Slot 1 for the failure surface - no new message.
          try { await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined, `❌ Failed: ${err}`); } catch { /* fire-and-forget */ }
          lifecycle.clearTaskState(taskId);
          lifecycle.unregisterTaskChat?.(taskId);
          return;
        }

        // In-progress edit via Slot 1. The lifecycle module's
        // editTodoSlot1 owns the throttle + identical-body
        // short-circuit, so this loop can run as fast as it likes
        // without spamming Telegram.
        const subtasks = (poll.subtasks as Array<{ key: string; description?: string; status: string }>) ?? [];
        const steps = subtasks.length > 0
          ? subtasks.map((s) => ({
              description: s.description ?? s.key,
              status: s.status === "completed" ? "completed" as const
                    : s.status === "executing" || s.status === "running" || s.status === "in_progress" ? "in_progress" as const
                    : s.status === "failed" ? "failed" as const : "pending" as const,
            }))
          : [{ description: `${poll.status as string}…`, status: "in_progress" as const }];
        await lifecycle.editTodoSlot1(ctx.telegram, taskId, steps);
      }

      // Hit the 5-minute ceiling - direct edit (we own Slot 1 already).
      try {
        await ctx.telegram.editMessageText(ctx.chat.id, statusMsg.message_id, undefined,
          `⏱ Task still running. Check dashboard for task ${taskId}`);
      } catch {
        // fire-and-forget
      }
      lifecycle.clearTaskState(taskId);
          lifecycle.unregisterTaskChat?.(taskId);
    } catch (err) {
      await reactFailed(ctx.telegram, ctx.chat.id, originalMsgId);
      await ctx.reply("❌ Error: " + (err instanceof Error ? err.message : String(err)));
    }
  });

  // /synthesize <task> - fire the Synthesizer to draft a workflow
  // from a natural-language task. Synchronous: hits the existing
  // /v1/workflows/generate primitive + saveWorkflowCandidate, replies
  // with the candidate id and a dashboard link. Project synthesis
  // (which needs the cascading agent loop) goes through the dashboard
  // /synthesizer page; not surfaced as a /synthesize subcommand here.
  bot.command("synthesize", async (ctx) => {
    const text = ctx.message.text.replace(/^\/synthesize\s*/, "").trim();
    if (!text) {
      await ctx.reply(
        "Usage: /synthesize <task description>\n\n" +
        "Example: /synthesize when a webhook fires, route through the triage agent and email the result\n\n" +
        "(For project scaffolding - visit the Synthesizer dashboard tab.)"
      );
      return;
    }

    await reactSeen(ctx);
    try {
      // Step 1: draft via /v1/workflows/generate (the existing
      // workflow plan-generation primitive).
      const gen = await apiFetch("/v1/workflows/generate", {
        method: "POST",
        body: JSON.stringify({ description: text }),
      }) as { nodes: unknown[]; edges: unknown[]; cost_usd?: number };

      if (!Array.isArray(gen.nodes) || !Array.isArray(gen.edges)) {
        throw new Error("Generator returned an unexpected shape");
      }

      // Step 2: save as a workflow_candidate via the synthesizer tool
      // dispatcher so all downstream observability (approval gate,
      // candidate listing) stays unified.
      const { saveWorkflowCandidate } = await import("./synthesizer/draft.js");
      const baseSlug = text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "tg-synth";
      const slug = `${baseSlug}-${Date.now().toString(36).slice(-5)}`;
      const name = text.length > 60 ? text.slice(0, 60).trim() + "…" : text;
      const out = await saveWorkflowCandidate({
        source_prompt: `[telegram] ${text}`,
        summary: `Telegram /synthesize: ${name}`,
        proposed_name: name,
        proposed_slug: slug,
        proposed_description: `Drafted via Telegram /synthesize on ${new Date().toISOString()}.`,
        nodes: gen.nodes,
        edges: gen.edges,
        gap_report: [],
        estimated_cost_min_usd: gen.cost_usd ?? 0,
        estimated_cost_max_usd: (gen.cost_usd ?? 0) * 1.5,
        tier: 2,
      });

      const reply = [
        bold("Synthesizer draft ready"),
        "",
        escapeMarkdown(`${gen.nodes.length} nodes, ${gen.edges.length} edges`),
        "",
        `Candidate: ${code(out.candidate_id)}`,
        `Approval:  ${code(out.approval_id)}`,
        "",
        escapeMarkdown("Open the Synthesizer dashboard tab to review and approve."),
      ].join("\n");
      await ctx.reply(reply, { parse_mode: "MarkdownV2" });
      await reactDone(ctx.telegram, ctx.chat.id, ctx.message.message_id);
    } catch (err) {
      await reactFailed(ctx.telegram, ctx.chat.id, ctx.message.message_id);
      await ctx.reply("❌ Synthesize failed: " + (err instanceof Error ? err.message : String(err)));
    }
  });

  // Plain text handler
  bot.on("text", async (ctx) => {
    const text = ctx.message.text.trim();
    if (text.startsWith("/")) return;

    // Standalone @slug (no prompt after it) → switch default assistant
    const switchMatch = text.match(/^@(\S+)$/);
    if (switchMatch && isValidSlug(switchMatch[1]) && validSlugs.has(switchMatch[1])) {
      const slug = switchMatch[1];
      const chatId = ctx.chat.id.toString();
      getPrefs(chatId).preferredAssistant = slug;
      await reactSeen(ctx);
      await ctx.reply(`Switched to @${slug}. All follow-up messages will use this assistant.`);
      return;
    }

    await handleChat(ctx, text);
  });

  async function handleChat(
    ctx: {
      chat: { id: number; type?: string };
      message?: { message_id: number };
      telegram: Telegraf["telegram"];
      reply: (t: string, opts?: Record<string, unknown>) => Promise<unknown>;
    },
    text: string,
    options: { oneShotPrivate?: boolean } = {}
  ): Promise<void> {
    const chatId = ctx.chat.id.toString();
    const messageId = ctx.message?.message_id;

    // 👀 reaction on receipt - purely visual, ignored on chats that don't support it
    if (messageId) await reactSeen(ctx);

    const { project: parsedProject, cleanText: afterProject } = parseProject(text);
    const { assistant: parsedAssistant, cleanText } = parseAssistant(afterProject);

    // Per-chat preferences fall back behind any inline @assistant / #project prefix.
    // parseAssistant returns "concierge" when there's no @prefix, so we treat that
    // as "no explicit choice" and let the preference take over.
    const prefs = getPrefs(chatId);
    const assistant = parsedAssistant !== "concierge"
      ? parsedAssistant
      : (prefs.preferredAssistant ?? "concierge");
    const project = parsedProject ?? prefs.preferredProject;

    // Privacy: per-chat persistent state OR one-shot /private flag.
    const chatPrivacyOn = await loadChatPrivacy(chatId);
    const privacyOn = options.oneShotPrivate || chatPrivacyOn;

    if (privacyOn) {
      const reachable = await isWorkstationAvailable();
      if (!reachable) {
        if (messageId) await reactFailed(ctx.telegram, ctx.chat.id, messageId);
        await ctx.reply("🔒 Private mode requested but the workstation is offline. Power it on or send standard mode (use /private_off to disable persistent Private mode).");
        return;
      }
    }

    const conversationId = chatConversations.get(chatId);
    logEvent("info", "telegram", "Message received", { metadata: { assistant, has_project: !!project, privacy: privacyOn ? "required" : "default" } });

    try {
      const data = await withTyping(ctx, async () => {
        const body: Record<string, string | undefined> = {
          message: cleanText,
          assistant,
          conversation_id: conversationId,
        };
        if (project) body.project = project;
        if (prefs.preferredModel) body.model_override = prefs.preferredModel;
        if (privacyOn) body.privacy = "required";
        // Groups/supergroups/channels are shared surfaces: replies are
        // visible to everyone present, so personal memory stays out.
        if (ctx.chat.type && ctx.chat.type !== "private") body.context_scope = "shared";
        return apiFetch("/v1/chat", {
          method: "POST",
          body: JSON.stringify(body),
        });
      });

      if (!conversationId && data.conversation_id) {
        chatConversations.set(chatId, data.conversation_id as string);
        capMap(chatConversations);
      }

      // Chat reply bodies stay PLAIN TEXT - model output is freeform and would
      // constantly break MarkdownV2 escaping. Only the bot's own structured
      // messages (help, /skills, /schedule, /report, /history) use MarkdownV2.
      const responseText = data.response as string;
      const chunks = formatForTelegram(privacyOn ? `🔒 ${responseText}` : responseText);
      for (const chunk of chunks) await ctx.reply(chunk);
      if (privacyOn) await ctx.reply("- Private mode (local workstation only)");

      // Render artifacts created during this turn - image_generate
      // returns image artifacts that should appear as photos here,
      // and doc/sheet artifacts get a "Open in Canvas" link back to
      // the dashboard. We upload image bytes directly via Telegram's
      // multipart sendPhoto API instead of giving Telegram a URL -
      // this works without any public-internet exposure of the API.
      const artifacts = (data.artifacts as Array<{
        id: string; type: string; renderer: string; title: string; url: string; mime: string | null;
      }> | undefined) ?? [];
      const apiBase = process.env.PUBLIC_API_URL ?? process.env.SC_PUBLIC_BASE_URL ?? "";
      const { loadArtifactBytes, dashboardArtifactUrl } = await import("./artifact-bridge.js");
      for (const a of artifacts) {
        try {
          if (a.renderer === "image" || (a.mime && a.mime.startsWith("image/"))) {
            const bytes = await loadArtifactBytes(a.id);
            if (bytes) {
              await (ctx.telegram as unknown as {
                sendPhoto: (chatId: number, photo: { source: Buffer; filename?: string }, opts?: { caption?: string }) => Promise<unknown>;
              }).sendPhoto(
                ctx.chat.id,
                { source: bytes.buffer, filename: bytes.filename },
                { caption: a.title.slice(0, 1024) },
              );
            } else {
              await ctx.reply(`🖼 ${a.title} - image bytes unavailable`);
            }
          } else if (a.renderer === "document" || a.renderer === "spreadsheet" || a.renderer === "meeting") {
            const dashUrl = dashboardArtifactUrl(a.id, apiBase);
            const kind = a.renderer === "document" ? "📝 Document"
                       : a.renderer === "spreadsheet" ? "📊 Spreadsheet"
                       : "🎙 Meeting";
            await ctx.reply(`${kind} created - "${a.title}"\nOpen in Canvas: ${dashUrl}`);
          } else {
            // Fallback: anything else attaches the raw bytes as a
            // generic document so the user can save it.
            const bytes = await loadArtifactBytes(a.id);
            if (bytes) {
              await (ctx.telegram as unknown as {
                sendDocument: (chatId: number, doc: { source: Buffer; filename?: string }, opts?: { caption?: string }) => Promise<unknown>;
              }).sendDocument(
                ctx.chat.id,
                { source: bytes.buffer, filename: bytes.filename },
                { caption: a.title.slice(0, 1024) },
              );
            }
          }
        } catch (err) {
          logEvent("warn", "telegram", `Artifact render failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // ✅ on completion
      if (messageId) await reactDone(ctx.telegram, ctx.chat.id, messageId);
    } catch (err) {
      logEvent("error", "telegram", `Chat error: ${err instanceof Error ? err.message : String(err)}`);
      if (messageId) await reactFailed(ctx.telegram, ctx.chat.id, messageId);
      await ctx.reply("❌ Error: " + (err instanceof Error ? err.message : String(err)));
    }
  }

  // Callback query handler - dispatches inline-keyboard taps. Five branches:
  // approve/reject (existing approval flow) + set_assistant/set_model/set_project
  // (new selection pickers from /assistant /model /project).
  bot.on("callback_query", async (ctx) => {
    const data = (ctx.callbackQuery as { data?: string }).data;
    if (!data) return;

    const [action, value] = data.split(":");
    if (!action) return;

    if (action === "approve") {
      const approvalId = value;
      if (!approvalId) return;
      try {
        await apiFetch(`/v1/approvals/${approvalId}`, {
          method: "POST",
          body: JSON.stringify({ decision: "approved" }),
        });
        await ctx.answerCbQuery("Approved!");
        await ctx.editMessageText("✅ Approved");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("PIN")) {
          await ctx.answerCbQuery("Tier 3 requires PIN - use the dashboard");
        } else {
          await ctx.answerCbQuery("Error: " + msg);
        }
      }
      return;
    }

    if (action === "reject") {
      const approvalId = value;
      if (!approvalId) return;
      try {
        await apiFetch(`/v1/approvals/${approvalId}`, {
          method: "POST",
          body: JSON.stringify({ decision: "rejected" }),
        });
        await ctx.answerCbQuery("Rejected");
        await ctx.editMessageText("❌ Rejected");
      } catch {
        // fire-and-forget
        await ctx.answerCbQuery("Error rejecting");
      }
      return;
    }

    if (action === "set_assistant") {
      const chatId = ctx.chat?.id.toString();
      if (!chatId || !value) return;
      getPrefs(chatId).preferredAssistant = value;
      await ctx.answerCbQuery(`Assistant: ${value}`);
      try { await ctx.editMessageText(`✅ Default assistant set to ${value}`); } catch { /* fire-and-forget */ }
      return;
    }

    if (action === "set_model") {
      const chatId = ctx.chat?.id.toString();
      if (!chatId || !value) return;
      getPrefs(chatId).preferredModel = value;
      await ctx.answerCbQuery(`Model: ${value}`);
      try { await ctx.editMessageText(`✅ Default model set to ${value}`); } catch { /* fire-and-forget */ }
      return;
    }

    if (action === "set_project") {
      const chatId = ctx.chat?.id.toString();
      if (!chatId) return;
      if (value === "_none") {
        delete getPrefs(chatId).preferredProject;
        await ctx.answerCbQuery("Project cleared");
        try { await ctx.editMessageText("✅ Project context cleared"); } catch { /* fire-and-forget */ }
      } else if (value) {
        getPrefs(chatId).preferredProject = value;
        await ctx.answerCbQuery(`Project: ${value}`);
        try { await ctx.editMessageText(`✅ Project context set to ${value}`); } catch { /* fire-and-forget */ }
      }
      return;
    }

    // ── Chapter 30 trust scope buttons (Slot 2) ──────────────────────────
    // Inline keyboard from postPermissionSlot2: tr_once / tr_task /
    // tr_project / tr_always / tr_deny  with the taskId in `value`.
    // Each branch POSTs to /v1/trust/rules to record the grant (or a
    // deny rule for tr_deny), then resolves the slot in the lifecycle
    // module so the keyboard collapses to "✓ <choice>".
    if (action.startsWith("tr_")) {
      const taskId = value;
      if (!taskId) return;
      const choice = action.slice(3); // "once" | "task" | "project" | "always" | "deny"
      try {
        const lifecycle = await import("./telegram-lifecycle.js");
        if (choice === "deny") {
          await apiFetch("/v1/trust/rules", {
            method: "POST",
            body: JSON.stringify({
              scope: "once", dimension: "tool",
              pattern: `task:${taskId}`,
              effect: "deny",
            }),
          });
        } else {
          const body: Record<string, string> = {
            scope: choice, dimension: "tool",
            pattern: `task:${taskId}`,
            effect: "allow",
          };
          if (choice === "task") body.task_id = taskId;
          await apiFetch("/v1/trust/rules", { method: "POST", body: JSON.stringify(body) });
        }
        await lifecycle.resolveSlot2(ctx.telegram, taskId, choice === "deny" ? "Denied" : choice.charAt(0).toUpperCase() + choice.slice(1));
        await ctx.answerCbQuery(choice === "deny" ? "Denied" : `Allowed (${choice})`);
      } catch (err) {
        await ctx.answerCbQuery("Error: " + (err instanceof Error ? err.message : String(err)));
      }
      return;
    }

    // ── Plan Card scope buttons (Slot 1's [Approve][Edit][Cancel]) ───────
    if (action === "pc_approve" || action === "pc_reject" || action === "pc_edit") {
      const taskId = value;
      if (!taskId) return;
      try {
        const respAction = action === "pc_approve" ? "approved"
                        : action === "pc_reject" ? "rejected" : "edited";
        await apiFetch(`/v1/tasks/${taskId}/plan-card/respond`, {
          method: "POST", body: JSON.stringify({ action: respAction }),
        });
        await ctx.answerCbQuery(respAction);
      } catch (err) {
        await ctx.answerCbQuery("Error: " + (err instanceof Error ? err.message : String(err)));
      }
      return;
    }
  });

  // ── Slot 2 / Slot 4 in-process WS subscriber ─────────────────────────────
  // Lights up the moment the trust layer or orchestrator broadcasts. The
  // bot is in the same process as the API, so we subscribe directly via
  // websocket.subscribeToEvents - no round-trip through our own WS client.
  // The subscriber is registered ONCE per bot startup; clearTaskState
  // wipes the chat→task mapping when each task ends.
  (async () => {
    const { subscribeToEvents } = await import("./websocket.js");
    const lifecycle = await import("./telegram-lifecycle.js");
    subscribeToEvents((event) => {
      const taskId = event.task_id;
      const chatId = lifecycle.getTaskChat?.(taskId);
      if (chatId === undefined) return; // not a Telegram-originated task

      if (event.type === "trust_prompt_required") {
        const data = event.data as { callDescription?: string; hardLimitTier?: 1 | 2 | 3 };
        lifecycle.postPermissionSlot2?.(
          bot.telegram,
          taskId,
          chatId,
          data.callDescription ?? "Permission needed",
          data.hardLimitTier,
        ).catch(() => { /* fire-and-forget; lifecycle module logs its own errors */ });
        return;
      }
      if (event.type === "task_complete" || event.type === "task_failed") {
        // Best-effort followups: orchestrator can attach
        // suggested_followups: string[] to the data blob; we surface
        // them as Slot 4 inline-keyboard buttons.
        const data = event.data as { suggested_followups?: string[] };
        if (Array.isArray(data.suggested_followups) && data.suggested_followups.length > 0) {
          lifecycle.postFollowupSlot4?.(bot.telegram, taskId, chatId, data.suggested_followups)
            .catch(() => { /* fire-and-forget */ });
        }
      }
    });
  })().catch((err) => {
    logEvent("warn", "telegram", `slot2/4 subscriber init failed: ${err instanceof Error ? err.message : String(err)}`);
  });

  // Start notification listener
  startNotificationListener(bot);

  // Launch bot (long-polling)
  setChannelRuntime("telegram", "connecting", "starting long-polling");
  bot.launch().catch((err) => {
    setChannelRuntime("telegram", "failed", err instanceof Error ? err.message : String(err));
    console.error(JSON.stringify({
      timestamp: new Date().toISOString(),
      msg: "Telegram bot failed to start",
      error: err instanceof Error ? err.message : String(err),
    }));
  });

  // Log startup after a brief delay (launch resolves async)
  setTimeout(async () => {
    try {
      const me = await bot.telegram.getMe();
      setChannelRuntime("telegram", "connected", `@${me.username}`);
      console.log(JSON.stringify({
        timestamp: new Date().toISOString(),
        msg: `Telegram bot started (@${me.username})`,
      }));
    } catch (err) {
      setChannelRuntime("telegram", "failed", err instanceof Error ? err.message : String(err));
      console.error(JSON.stringify({
        timestamp: new Date().toISOString(),
        msg: "Telegram bot status unknown",
        error: err instanceof Error ? err.message : String(err),
      }));
    }
  }, 3000);

  // Graceful stop
  process.once("SIGINT", () => bot.stop("SIGINT"));
  process.once("SIGTERM", () => bot.stop("SIGTERM"));
}

function startNotificationListener(bot: Telegraf): void {
  let ownerChatId: string | null = null;

  bot.use((ctx, next) => {
    if (ctx.chat && !ownerChatId) ownerChatId = ctx.chat.id.toString();
    return next();
  });

  setTimeout(() => connectWs(), 5000);

  function connectWs() {
    try {
      const ws = new WebSocket(`ws://localhost:3000/ws?token=${serviceToken}`);
      ws.on("message", (data) => {
        if (!ownerChatId) return;
        try {
          const event = JSON.parse(data.toString());

          if (event.type === "task_complete") {
            bot.telegram.sendMessage(ownerChatId,
              `✅ Task complete: ${((event.data.result_preview as string) ?? "Done").slice(0, 300)}`
            ).catch(() => {});
          }

          if (event.type === "approval_request") {
            bot.telegram.sendMessage(ownerChatId,
              `⚠️ Approval required (Tier ${event.data.tier})\n\n${event.data.summary ?? event.data.category}`,
              {
                reply_markup: {
                  inline_keyboard: [[
                    { text: "✅ Approve", callback_data: `approve:${event.data.approval_id}` },
                    { text: "❌ Reject", callback_data: `reject:${event.data.approval_id}` },
                  ]],
                },
              }
            ).catch(() => {});
          }
        } catch { /* fire-and-forget */ }
      });
      ws.on("close", () => setTimeout(connectWs, 5000));
      ws.on("error", () => {});
    } catch {
      // fire-and-forget
      setTimeout(connectWs, 5000);
    }
  }
}
