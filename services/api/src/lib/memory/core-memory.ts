/**
 * Core memory store. Persistent key/value preferences surfaced into the
 * system prompt at session-start. Bounded to a hard character cap so the
 * always-in-context tier cannot grow unbounded (Hermes Chapter 26.5).
 *
 * IMPORTANT - frozen-snapshot rule:
 *   This module MUST NOT call invalidateSessionPrompt. Core memory writes
 *   persist to the database immediately and become visible in the system
 *   prompt only when the next session starts (or another natural cache-key
 *   change occurs). The agent stays in sync via the live_state field on
 *   the tool response; the cached prompt stays frozen.
 *   See lib/prompt/system-prompt-cache.ts for the full pattern.
 */
import { query } from "../db.js";
import { logEvent } from "../observability/logger.js";
import { scanMemoryContent, toLogPayload, toRejectResponse, type Writer, type ScanRejectResponse } from "../security/memory-scanner.js";

const MAX_ITEMS = parseInt(process.env.CORE_MEMORY_MAX_ITEMS ?? "20", 10);

/** Bounded tier: total char_length(value) across all rows. Defaults match
 *  Hermes spec; configurable via env. The DB CHECK constraint enforces the
 *  same cap as a backstop. */
const CORE_CHAR_LIMIT = parseInt(process.env.MEMORY_CORE_CHAR_LIMIT ?? "2200", 10);
const CAPACITY_WARNING_RATIO = Number(process.env.MEMORY_CAPACITY_WARNING_THRESHOLD ?? "0.8");

export const CORE_MEMORY_LIMIT = CORE_CHAR_LIMIT;

export async function getCoreMemory(): Promise<Array<{ key: string; value: string; category: string }>> {
  const result = await query<{ key: string; value: string; category: string }>(
    "SELECT key, value, category FROM core_memory ORDER BY category, key LIMIT $1",
    [MAX_ITEMS]
  );
  return result.rows;
}

/** Total char_length(value) across every core_memory row. Mirrors the DB
 *  function sandcastles_core_memory_total_size used by the CHECK. */
export async function getCoreMemoryTotalSize(): Promise<number> {
  const r = await query<{ total: string | number | null }>(
    "SELECT COALESCE(SUM(char_length(value)), 0)::text AS total FROM core_memory"
  );
  return Number(r.rows[0]?.total ?? 0);
}

/** Char length of a single existing entry, or 0 if absent. */
async function getEntrySize(key: string): Promise<number> {
  const r = await query<{ size: number | null }>(
    "SELECT char_length(value) AS size FROM core_memory WHERE key = $1",
    [key]
  );
  return r.rows[0]?.size ?? 0;
}

export interface CapacityWarning {
  tier: "core_memory";
  current_size: number;
  limit: number;
  pct: number;
  message: string;
}

function buildCapacityWarning(currentSize: number): CapacityWarning | undefined {
  const pct = currentSize / CORE_CHAR_LIMIT;
  if (pct < CAPACITY_WARNING_RATIO) return undefined;
  return {
    tier: "core_memory",
    current_size: currentSize,
    limit: CORE_CHAR_LIMIT,
    pct: Math.round(pct * 100),
    message: `core_memory at ${Math.round(pct * 100)}% capacity (${currentSize}/${CORE_CHAR_LIMIT}). Consolidate related entries into shorter, denser ones before adding more.`,
  };
}

export interface CapacityError {
  success: false;
  error: string;
  tier: "core_memory";
  current_size: number;
  limit: number;
  incoming_size: number;
  current_entries: Array<{ key: string; value: string; category: string }>;
  usage: string;
  note: string;
}

export interface CapacitySuccess {
  success: true;
  action: "set" | "delete";
  target: "core_memory";
  key: string;
  value?: string;
  live_state: CoreMemoryLiveState;
  capacity_warning?: CapacityWarning;
}

export type CapacityResult = CapacitySuccess | CapacityError | ScanRejectResponse;

/**
 * Bounded write with security scanning. Pipeline:
 *   1. Scan candidate content for injection / credential / SSH /
 *      invisible-Unicode / destructive / exfil patterns.
 *      Block-tier findings reject before capacity check.
 *      Warn-tier findings log and proceed.
 *   2. Capacity gate (Prompt 2). Net-growth gated; shrinks always succeed.
 *   3. Persist.
 * Order matters: a scan reject NEVER touches the capacity counter.
 *
 * `opts.writer` defaults to "human" because core_memory writes today come
 * from the dashboard route. When an agent-callable memory tool lands, it
 * will pass writer="agent".
 */
export async function setCoreMemoryBounded(
  key: string,
  value: string,
  category = "preference",
  opts: { writer?: Writer; allowlist_signals?: string[]; user_override_token?: string } = {}
): Promise<CapacityResult> {
  const writer: Writer = opts.writer ?? "human";

  // 1. SCAN. Reject before any capacity arithmetic; warn-tier logs and
  //    falls through.
  const verdict = scanMemoryContent(value, {
    writer,
    allowlist_signals: opts.allowlist_signals,
    user_override_token: opts.user_override_token,
  });
  if (verdict.verdict === "reject") {
    logEvent("warn", "memory", "memory_scan_rejected", { metadata: toLogPayload(verdict, writer, "core_memory", key) });
    return toRejectResponse(verdict);
  }
  if (verdict.findings.length > 0) {
    logEvent("info", "memory", "memory_scan_warning", { metadata: toLogPayload(verdict, writer, "core_memory", key) });
  }
  // The user-override path may have stripped a leading token - persist the
  // canonical post-strip value, not the raw input.
  if (verdict.verdict === "allow" && verdict.stripped_content !== undefined) {
    value = verdict.stripped_content;
  }

  const currentTotal = await getCoreMemoryTotalSize();
  const existingSize = await getEntrySize(key);
  const incomingSize = value.length;
  const projected = currentTotal - existingSize + incomingSize;

  if (projected > CORE_CHAR_LIMIT) {
    const entries = await getCoreMemory();
    logEvent("warn", "memory", "memory_capacity_error", {
      metadata: {
        event: "memory_capacity_error",
        tier: "core_memory",
        current_size: currentTotal,
        limit: CORE_CHAR_LIMIT,
        incoming_size: incomingSize,
      },
    });
    return {
      success: false,
      error: `core_memory at ${currentTotal}/${CORE_CHAR_LIMIT} chars. Adding this entry (${incomingSize} chars, projected total ${projected}) would exceed the limit. Replace or remove existing entries first.`,
      tier: "core_memory",
      current_size: currentTotal,
      limit: CORE_CHAR_LIMIT,
      incoming_size: incomingSize,
      current_entries: entries,
      usage: `${currentTotal}/${CORE_CHAR_LIMIT}`,
      note: "Read current_entries, consolidate or replace, then retry. The agent does the curation; the system never auto-evicts.",
    };
  }

  await query(
    `INSERT INTO core_memory (key, value, category)
     VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = $2, category = $3, updated_at = NOW()`,
    [key, value, category]
  );
  const { emitProjectEvent } = await import("../workflows/event-trigger-fire.js");
  emitProjectEvent("memory_changed", { key, category, action: "set" }).catch(() => undefined);

  const newTotal = await getCoreMemoryTotalSize();
  const warning = buildCapacityWarning(newTotal);
  if (warning) {
    logEvent("info", "memory", "memory_capacity_warning", {
      metadata: { event: "memory_capacity_warning", tier: "core_memory", current_size: newTotal, limit: CORE_CHAR_LIMIT },
    });
  }
  return {
    success: true,
    action: "set",
    target: "core_memory",
    key,
    value,
    live_state: await getCoreMemoryLiveState(),
    capacity_warning: warning,
  };
}

/** Legacy unchecked write - kept for back-compat call sites that have
 *  already validated, but new code should use setCoreMemoryBounded. */
export async function setCoreMemory(key: string, value: string, category = "preference"): Promise<void> {
  await query(
    `INSERT INTO core_memory (key, value, category)
     VALUES ($1, $2, $3)
     ON CONFLICT (key) DO UPDATE SET value = $2, category = $3, updated_at = NOW()`,
    [key, value, category]
  );
}

export async function deleteCoreMemory(key: string): Promise<boolean> {
  const result = await query("DELETE FROM core_memory WHERE key = $1 RETURNING key", [key]);
  if (result.rows.length > 0) {
    const { emitProjectEvent } = await import("../workflows/event-trigger-fire.js");
    emitProjectEvent("memory_changed", { key, action: "delete" }).catch(() => undefined);
  }
  return result.rows.length > 0;
}

/**
 * Returns the post-write live state for the memory tool's response payload.
 * Use this when surfacing the result of an `add` / `set` / `delete` to the
 * agent so it sees what the persisted store now contains, even though the
 * system prompt remains frozen.
 */
export interface CoreMemoryLiveState {
  entries: Array<{ key: string; value: string; category: string }>;
  count: number;
  capacity: number;
  usage: string;
  /** Bounded-tier byte budget. */
  char_limit: number;
  char_usage: string;
  char_pct: number;
  note: string;
}

export async function getCoreMemoryLiveState(): Promise<CoreMemoryLiveState> {
  const entries = await getCoreMemory();
  const totalChars = await getCoreMemoryTotalSize();
  return {
    entries,
    count: entries.length,
    capacity: MAX_ITEMS,
    usage: `${entries.length}/${MAX_ITEMS}`,
    char_limit: CORE_CHAR_LIMIT,
    char_usage: `${totalChars}/${CORE_CHAR_LIMIT}`,
    char_pct: Math.round((totalChars / CORE_CHAR_LIMIT) * 100),
    note: "This change is persisted. It will appear in the system prompt at next session start.",
  };
}

/**
 * Render the bounded core_memory block for the frozen system prompt.
 * Empty store still emits the header at 0% so the prompt structure stays
 * stable across rebuilds (preserves prefix-cache hits).
 *
 * Header shape:
 *   ══════════════════════════════════════════════
 *   MEMORY (your personal notes) [{pct}% - {used}/{limit} chars]
 *   ══════════════════════════════════════════════
 *   {entry 1}
 *   §
 *   {entry 2}
 *
 * Followed by the agent-facing instruction block about consolidation +
 * information density. The persistence-note line from Prompt 1 is kept.
 */
export async function formatCoreMemoryForPrompt(): Promise<string> {
  const items = await getCoreMemory();
  const totalChars = await getCoreMemoryTotalSize();
  const pct = Math.round((totalChars / CORE_CHAR_LIMIT) * 100);

  // P6-1: read-time scan on each entry. Block-tier in enforce mode excludes
  // the entry; log_only mode passes through with a structured log row.
  // Runs once per session per cache key per the frozen-snapshot contract.
  const { scanRetrievedMemory } = await import("../security/memory-scanner.js");
  const safeItems = [];
  for (const item of items) {
    const r = await scanRetrievedMemory(item.value, {
      source: "core_memory",
      itemId: item.key,
    });
    if (r.ok) safeItems.push(item);
  }

  const RULE = "═".repeat(46);
  const header = `${RULE}\nMEMORY (your personal notes) [${pct}% - ${totalChars}/${CORE_CHAR_LIMIT} chars]\n${RULE}`;
  const body = safeItems.length === 0
    ? ""
    : safeItems.map((i) => `${i.key}: ${i.value}`).join("\n§\n");

  const instructions = `**Bounded memory.** Your core_memory store has a limit of ${CORE_CHAR_LIMIT} characters. The header above shows current usage. When the store is above 80% capacity, consolidate related entries into shorter, denser ones before adding new information. If a memory write returns a capacity error, read the current entries from the error response and use replace to merge them before retrying.

**Information density.** Pack multiple related facts into a single entry rather than splitting one fact per entry. Example of a good entry: "Project ~/code/api uses Go 1.22, sqlc for DB queries, chi router. Tests via 'make test'. CI in GitHub Actions." Example of bad entries: three separate entries saying "Project uses Go", "Project uses sqlc", "Project tests via make test."

Your memory writes are persisted immediately but appear in the system prompt only at the next session start. Tool results show the live state.`;

  return body
    ? `${header}\n${body}\n\n${instructions}`
    : `${header}\n\n${instructions}`;
}
