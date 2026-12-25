/**
 * Web-push sink - lands KAIROS alerts on the phone's lock screen via the
 * existing push subscription store (Settings > Push Notifications). No-op
 * when there are no subscriptions; per-sink errors are swallowed upstream.
 */
import { sendPushNotification } from "../../push.js";
import type { AlertRow } from "../types.js";

export async function deliverToPush(alert: AlertRow): Promise<void> {
  const title = `[${alert.severity.toUpperCase()}] ${alert.title}`;
  const body = (alert.body ?? "").slice(0, 180);
  await sendPushNotification(title, body, "/alerts");
}
