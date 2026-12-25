/**
 * Telegram sink - formats the alert as a Markdown message and ships
 * it via the existing sendTelegramNotification utility (same channel
 * the workflow executor's notify case uses, so the bot config is
 * already wired up).
 *
 * Format mirrors the spec:
 *   <emoji> *[SEVERITY]* <title>
 *
 *   <body if present>
 *
 *   _Detector: `<detector_id>`_
 *   _First seen: <relative time>_
 *
 * sendTelegramNotification is fire-and-forget; the dispatch loop
 * doesn't block on delivery. If TELEGRAM_BOT_TOKEN isn't set, the
 * util short-circuits to a no-op so dev environments stay quiet.
 */
import { sendTelegramNotification } from "../../telegram-notify.js";
import type { AlertRow } from "../types.js";

const SEVERITY_EMOJI: Record<string, string> = {
  critical: "🚨",
  warn: "⚠️",
  info: "ℹ️",
};

function relativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s ago`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`;
  return `${Math.floor(ms / 86_400_000)}d ago`;
}

export async function deliverToTelegram(alert: AlertRow): Promise<void> {
  const emoji = SEVERITY_EMOJI[alert.severity] ?? "•";
  const lines: string[] = [
    `${emoji} *[${alert.severity.toUpperCase()}]* ${alert.title}`,
  ];
  if (alert.body && alert.body.trim().length > 0) {
    lines.push("");
    lines.push(alert.body);
  }
  lines.push("");
  lines.push(`_Detector:_ \`${alert.detector_id}\``);
  lines.push(`_First seen:_ ${relativeTime(alert.first_seen_at)}`);
  await sendTelegramNotification(lines.join("\n"));
}
