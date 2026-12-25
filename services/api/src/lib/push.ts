import webpush from "web-push";
import { query } from "./db.js";
import { config } from "./config/env.js";

const VAPID_PUBLIC = config.VAPID_PUBLIC_KEY ?? "";
const VAPID_PRIVATE = config.VAPID_PRIVATE_KEY ?? "";
const VAPID_SUBJECT = config.VAPID_SUBJECT ?? "mailto:admin@localhost";

let configured = false;

if (VAPID_PUBLIC && VAPID_PRIVATE) {
  webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC, VAPID_PRIVATE);
  configured = true;
}

export async function sendPushNotification(title: string, body: string, url?: string): Promise<void> {
  if (!configured) return;

  const result = await query<{ id: string; endpoint: string; p256dh: string; auth: string }>(
    "SELECT id, endpoint, p256dh, auth FROM push_subscriptions"
  );

  for (const sub of result.rows) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        JSON.stringify({ title, body, url: url ?? "/" })
      );
    } catch (err) {
      const statusCode = (err as { statusCode?: number }).statusCode;
      if (statusCode === 410 || statusCode === 404) {
        await query("DELETE FROM push_subscriptions WHERE id = $1", [sub.id]);
      }
    }
  }
}
