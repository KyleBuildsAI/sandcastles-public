/**
 * v1.4.0 Phase A.6 - per-step soft-timeout primitive.
 *
 * Extracted from agent-runner so it's directly testable. The runner
 * wraps think, act (per-tool), and replan with withPhaseTimeout. Stall
 * throws StallTimeoutError; the runner catches and routes to
 * setTaskBlocked with reason="stall_timeout" - distinct from terminal
 * failure, resumable by the user.
 *
 * The orphaned promise keeps running on timeout - there's no
 * cancellation primitive for chatCompletion or arbitrary tools in this
 * codebase. The orphan eventually resolves into the void; the run has
 * already moved on.
 */

const DEFAULT_THINK_MS = 90_000;
const DEFAULT_TOOL_MS = 30_000;
const DEFAULT_REPLAN_MS = 120_000;

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function thinkTimeoutMs(): number {
  return intEnv("AGENT_TIMEOUTS_THINK_MS", DEFAULT_THINK_MS);
}

export function replanTimeoutMs(): number {
  return intEnv("AGENT_TIMEOUTS_REPLAN_MS", DEFAULT_REPLAN_MS);
}

export function toolTimeoutMs(toolName: string): number {
  // Per-tool override: AGENT_TIMEOUTS_PER_TOOL_MS_<TOOL_NAME>
  const overrideKey = `AGENT_TIMEOUTS_PER_TOOL_MS_${toolName.toUpperCase()}`;
  const overrideRaw = process.env[overrideKey];
  if (overrideRaw) {
    const n = parseInt(overrideRaw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return intEnv("AGENT_TIMEOUTS_TOOL_MS", DEFAULT_TOOL_MS);
}

export class StallTimeoutError extends Error {
  constructor(public phase: string, public timeoutMs: number) {
    super(`stalled in phase ${phase} for ${timeoutMs}ms`);
    this.name = "StallTimeoutError";
  }
}

/**
 * Race a phase against its timeout. Resolves with the inner result or
 * rejects with StallTimeoutError. The inner promise keeps running on
 * timeout (no cancellation), but the caller's await has already moved on.
 */
export async function withPhaseTimeout<T>(
  phase: string,
  timeoutMs: number,
  inner: () => Promise<T>,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeoutP = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StallTimeoutError(phase, timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([inner(), timeoutP]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
