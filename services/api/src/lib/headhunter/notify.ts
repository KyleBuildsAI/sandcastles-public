/** Email alerts for new high-scoring matches (reuses the Gmail sender). */
import { sendEmailFromWorkflow } from "../tools/email.js";
import { getNotificationRecipient } from "../config/notifications.js";
import { logEvent } from "../observability/logger.js";
import * as store from "./store.js";
import type { HeadhunterConfig } from "./types.js";

export async function notifyNewMatches(config: HeadhunterConfig): Promise<number> {
  if (!config.notify_enabled) return 0;
  const matches = await store.getUnnotifiedMatches(config.notify_min_score);
  if (matches.length === 0) return 0;

  let to: string | null = null;
  try {
    to = (await getNotificationRecipient("email")).address;
  } catch {
    to = process.env.GMAIL_ADDRESS?.trim() || null;
  }
  if (!to) {
    logEvent("info", "headhunter", "notify skipped: no email recipient (set NOTIFICATION_EMAIL or GMAIL_ADDRESS)");
    return 0;
  }

  const lines = matches.map((m) => `${m.score}%  ${m.title} - ${m.company} (${m.location})${m.salary ? ` - ${m.salary}` : ""}\n${m.url}`);
  const subject = `Headhunter: ${matches.length} new match${matches.length === 1 ? "" : "es"} (top ${matches[0].score}%)`;
  const body = `New jobs scoring ${config.notify_min_score}%+ against your resume:\n\n${lines.join("\n\n")}\n\nOpen SandCastles Headhunter to tailor a cover letter and apply.`;

  try {
    await sendEmailFromWorkflow(to, subject, body);
    await store.markNotified(matches.map((m) => m.id));
    logEvent("info", "headhunter", `emailed ${matches.length} matches to ${to}`);
    return matches.length;
  } catch (e) {
    logEvent("warn", "headhunter", `notify failed: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  }
}
