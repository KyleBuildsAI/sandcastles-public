/**
 * Notification recipient resolver (D2).
 *
 * Centralizes recipient configuration for the four notify:* channels.
 * Replaces hardcoded addresses in workflow data (UFC-3's emailOut node
 * was the canonical example) with env-var resolution at execution time.
 *
 * Throw-if-unset by design - no hardcoded fallback constants. Reasons:
 *   1. D2's whole purpose is to remove hardcoded recipient PII from the
 *      codebase. Reintroducing it as a fallback constant would shape-shift
 *      the value rather than remove it, and would leak PII into the public
 *      repo on every commit.
 *   2. Silent fallback to a default address masks configuration errors -
 *      operators wouldn't notice that NOTIFICATION_EMAIL is unset until
 *      they happen to check who's receiving the alerts. Throw-on-unset
 *      surfaces the gap immediately.
 *
 * Settings-table extension is on the debt queue: when an app-wide
 * settings table is added (or user_profile gains notification_* columns),
 * the resolver gains a second branch before the throw. For v1, env-only.
 *
 * Per-call env read (no module-load caching) so env changes propagate on
 * next call. Enables in-process verification tests without container
 * restart.
 */

export type NotificationChannel = "email" | "telegram" | "discord" | "push";

export interface NotificationRecipient {
  channel: NotificationChannel;
  /** Per-channel-typed string: email address (email), chat_id (telegram),
   *  webhook URL (discord), device token (push). String-typed for
   *  uniformity; semantic shape varies by channel. */
  address: string;
  source: "env" | "settings";
}

export class NotificationNotConfiguredError extends Error {
  constructor(channel: NotificationChannel, envVarName: string) {
    super(
      `No notification recipient configured for channel '${channel}'. ` +
        `Set ${envVarName} in .env (or add to settings table if available).`,
    );
    this.name = "NotificationNotConfiguredError";
  }
}

const ENV_VARS: Record<NotificationChannel, string> = {
  email: "NOTIFICATION_EMAIL",
  telegram: "NOTIFICATION_TELEGRAM",
  discord: "NOTIFICATION_DISCORD",
  push: "NOTIFICATION_PUSH",
};

export function envVarNameFor(channel: NotificationChannel): string {
  return ENV_VARS[channel];
}

export async function getNotificationRecipient(
  channel: NotificationChannel,
): Promise<NotificationRecipient> {
  // Per-call env read - no module-load cache. Env changes propagate on
  // the next call. (Tests rely on this; in-process process.env mutation
  // is honored without container restart.)
  const envValue = process.env[ENV_VARS[channel]];
  if (envValue && envValue.trim()) {
    return { channel, address: envValue.trim(), source: "env" };
  }

  // TODO(brain): when a general-purpose settings table exists (or
  // user_profile gains notification_<channel> columns), query here
  // before throwing.

  throw new NotificationNotConfiguredError(channel, ENV_VARS[channel]);
}
