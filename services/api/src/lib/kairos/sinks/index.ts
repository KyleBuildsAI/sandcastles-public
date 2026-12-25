/**
 * Sink dispatcher - maps a sink-string to its delivery module.
 *
 * publishAlert reads the alert_routes row for the alert's severity,
 * gets back a string[] of sink names, and calls dispatchToSink for
 * each. Adding a new sink (Discord, email, sms) = one entry here +
 * a UPDATE on alert_routes.sinks; no schema change.
 *
 * Errors per-sink are logged + swallowed so a Telegram outage can't
 * stop the dashboard insert from happening (and vice versa).
 */
import { deliverToDashboard } from "./dashboard.js";
import { deliverToTelegram } from "./telegram.js";
import { deliverToWebhook } from "./webhook.js";
import { deliverToPush } from "./push.js";
import type { AlertRow } from "../types.js";

export async function dispatchToSink(sink: string, alert: AlertRow): Promise<void> {
  try {
    switch (sink) {
      case "dashboard":
        await deliverToDashboard(alert);
        return;
      case "telegram":
        await deliverToTelegram(alert);
        return;
      case "webhook":
        await deliverToWebhook(alert);
        return;
      case "push":
        await deliverToPush(alert);
        return;
      default:
        // Unknown sink in the route table - log and skip. The dashboard
        // remains the source of truth so the alert is still visible.
        // TODO(brain): per-route validation on insert/update would
        //   prevent this state at the source rather than here.
        console.warn(`[kairos] dispatchToSink: unknown sink "${sink}", skipping`);
        return;
    }
  } catch (err) {
    console.warn(`[kairos] sink "${sink}" failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
