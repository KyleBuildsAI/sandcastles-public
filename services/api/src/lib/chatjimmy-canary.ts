/**
 * ChatJimmy nano health canary.
 *
 * A direct, isolated probe of the keyless chatjimmy.ai demo (via the local
 * jimmy-proxy). It deliberately does NOT go through chatCompletion / resolveModel
 * and does NOT touch cost accounting -- it only watches for the demo going dark
 * (network/HTTP failure OR an empty 200, the exact degraded-but-up failure mode)
 * and alerts the operator over Telegram on the transition into and out of that
 * state. Dedup is by status transition, so a prolonged outage does not spam.
 *
 * Scheduling mirrors the user-schedule pattern (lib/schedules.ts): a BullMQ
 * repeatable job, re-registered idempotently at api startup, so it survives api
 * restart, a Redis wipe, and a host reboot. See lib/worker.ts (processor) and
 * index.ts (startup registration). Disable with CHATJIMMY_CANARY_ENABLED=false.
 */
import { taskQueue } from "./queue.js";
import { logEvent } from "./observability/logger.js";
import { sendTelegramNotification } from "./telegram-notify.js";

export const CHATJIMMY_CANARY_JOB = "chatjimmy-canary";

// The proxy is reached at the sandcastles-net bridge gateway from inside the api
// container (same address LiteLLM uses). Overridable for tests / relocation.
const PROXY_BASE = process.env.CHATJIMMY_PROXY_URL ?? "http://172.18.0.1:4100";
const INTERVAL_MS = Number(process.env.CHATJIMMY_CANARY_INTERVAL_MS ?? 15 * 60 * 1000);
const PROBE_TIMEOUT_MS = Number(process.env.CHATJIMMY_CANARY_TIMEOUT_MS ?? 20_000);
const ENABLED = process.env.CHATJIMMY_CANARY_ENABLED !== "false";

// In-process dedup state. Resets on api restart: if the demo is still down after
// a restart, the next probe re-alerts once -- acceptable, since a restart during
// an outage is itself worth surfacing. In steady state, only transitions alert.
let lastStatus: "up" | "down" | null = null;

/** Exposed for tests: reset the dedup state. */
export function _resetCanaryState(): void {
  lastStatus = null;
}

/**
 * Direct probe: a tiny fixed completion straight to the proxy, bypassing
 * LiteLLM, the router, and all cost logging. "down" = any network/HTTP error or
 * an empty / whitespace-only completion body.
 */
export async function probeChatjimmy(): Promise<{ ok: boolean; reason: string }> {
  try {
    const res = await fetch(`${PROXY_BASE}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "llama3.1-8B",
        messages: [{ role: "user", content: "ping" }],
        max_tokens: 5,
      }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string | null } }> };
    const content = data?.choices?.[0]?.message?.content;
    if (!content || String(content).trim().length === 0) return { ok: false, reason: "empty response" };
    return { ok: true, reason: "ok" };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Run one canary cycle: probe, then alert ONLY on a status transition
 * (healthy->down or down->recovered). Returns whether an alert was sent so tests
 * can assert the dedup behaviour without a live Telegram round-trip.
 */
export async function runChatjimmyCanary(): Promise<{ status: "up" | "down"; alerted: boolean; reason: string }> {
  const { ok, reason } = await probeChatjimmy();
  const status: "up" | "down" = ok ? "up" : "down";
  let alerted = false;

  if (status === "down" && lastStatus !== "down") {
    alerted = true;
    logEvent("warn", "canary", `chatjimmy-nano canary DOWN: ${reason}`, {
      metadata: { event: "chatjimmy_canary", status: "down", reason, alerted },
    });
    await sendTelegramNotification(
      `⚠️ *ChatJimmy nano* canary: DOWN (${reason}). The keyless demo is failing or returning empty; nano traffic reroutes to claude-haiku-4-5.`,
    );
  } else if (status === "up" && lastStatus === "down") {
    alerted = true;
    logEvent("info", "canary", "chatjimmy-nano canary RECOVERED", {
      metadata: { event: "chatjimmy_canary", status: "up", reason, alerted },
    });
    await sendTelegramNotification("✅ *ChatJimmy nano* canary: RECOVERED. The demo is answering again.");
  } else {
    logEvent("info", "canary", `chatjimmy-nano canary ${status} (${reason})`, {
      metadata: { event: "chatjimmy_canary", status, reason, alerted },
    });
  }

  lastStatus = status;
  return { status, alerted, reason };
}

/**
 * (Re)register the repeatable canary job. Idempotent: any prior canary
 * repeatable is removed first so repeated boots never stack duplicates. No-op
 * when disabled. Called once at api startup.
 */
export async function scheduleChatjimmyCanary(): Promise<void> {
  // Always clear any prior canary repeatable first, so disabling (then restart)
  // actually stops it and re-enabling never stacks duplicates.
  try {
    const jobs = await taskQueue.getRepeatableJobs();
    for (const job of jobs) {
      if (job.name === CHATJIMMY_CANARY_JOB) await taskQueue.removeRepeatableByKey(job.key);
    }
  } catch (err) {
    logEvent("warn", "canary", `Failed to clear existing canary repeatable: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!ENABLED) {
    logEvent("info", "canary", "chatjimmy-nano canary disabled (CHATJIMMY_CANARY_ENABLED=false)");
    return;
  }
  await taskQueue.add(
    CHATJIMMY_CANARY_JOB,
    {},
    { repeat: { every: INTERVAL_MS }, removeOnComplete: true, removeOnFail: false },
  );
  logEvent("info", "canary", `chatjimmy-nano canary scheduled every ${Math.round(INTERVAL_MS / 60000)}m`);
}
