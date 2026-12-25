/**
 * Webhook sink — delivers alerts to the user's outgoing-webhook integrations
 * (custom_integrations, kind='webhook'). The JSON body carries both `text`
 * (Slack incoming-webhook field) and `content` (Discord field) plus the raw
 * structured alert, so a Slack, Discord, or custom endpoint all get something
 * usable. No-op when the user has no webhook integrations configured.
 *
 * Errors per webhook are logged and swallowed — a dead Slack URL must not
 * block the dashboard/telegram sinks or the alert insert.
 */
import { query } from "../../db.js";
import type { AlertRow } from "../types.js";

const SEVERITY_EMOJI: Record<string, string> = { critical: "🚨", warn: "⚠️", info: "ℹ️" };

export async function deliverToWebhook(alert: AlertRow): Promise<void> {
  const rows = await query<{ config: { url?: string } }>(
    "SELECT config FROM custom_integrations WHERE kind = 'webhook' AND enabled = true",
  );
  if (rows.rows.length === 0) return;

  const emoji = SEVERITY_EMOJI[alert.severity] ?? "•";
  const text = `${emoji} [${alert.severity.toUpperCase()}] ${alert.title}${alert.body ? `\n${alert.body}` : ""}`;
  const payload = JSON.stringify({
    text,                 // Slack incoming webhook
    content: text,        // Discord webhook
    source: "sandcastles",
    severity: alert.severity,
    title: alert.title,
    body: alert.body,
    detector: alert.detector_id,
  });

  await Promise.all(rows.rows.map(async (r) => {
    const url = r.config?.url;
    if (!url) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8_000);
    try {
      await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        signal: ctrl.signal,
      });
    } catch (err) {
      console.warn(`[kairos] webhook delivery failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }));
}
