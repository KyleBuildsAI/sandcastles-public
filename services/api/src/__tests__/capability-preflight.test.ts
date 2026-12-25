/**
 * v1.4.0 Phase D.1 - Capability preflight integration tests.
 *
 * Locks:
 *   (a) clean state (registry has tool, agent claims it, assistant
 *       granted) → ok=true with usable_tools populated
 *   (b) tool missing from registry → BlockedReport, trust event,
 *       run NOT started
 *   (c) tool granted but assistant lacks permission row → BlockedReport
 *       with kind=capability_gap
 *   (d) agent's assistant slug doesn't resolve → blocked
 *   (e) trust_prompt_required event carries kind="capability_gap"
 *       and the options array the surface uses
 *
 * Uses mock.module for db/websocket/logger - same shape as
 * lifecycle-helper.test.ts.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

interface DbState {
  agents: Array<{ slug: string; enabled: boolean; assistant_slug: string | null; tools: string[] }>;
  perms: Array<{ assistant_slug: string; tool_name: string; allowed: boolean }>;
  errorDetailsWrites: Array<{ id: string; error_details: string }>;
  taskPhases: Map<string, { lifecycle_phase: string; status: string }>;
}

const dbState: DbState = {
  agents: [],
  perms: [],
  errorDetailsWrites: [],
  taskPhases: new Map(),
};

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string, params?: unknown[]) => {
      // Preflight loadAgentRowForRunner
      if (sql.includes("FROM agents a LEFT JOIN assistants ass ON a.assistant_id = ass.slug")) {
        const [slug] = (params ?? []) as [string];
        const a = dbState.agents.find((x) => x.slug === slug);
        return { rows: a ? [{ slug: a.slug, enabled: a.enabled, assistant_slug: a.assistant_slug, tools: a.tools }] : [] };
      }
      // Preflight loadAssistantPermissions
      if (sql.includes("FROM tool_permissions tp") && sql.includes("WHERE ass.slug = $1")) {
        const [slug] = (params ?? []) as [string];
        const rows = dbState.perms
          .filter((p) => p.assistant_slug === slug)
          .map((p) => ({ assistant_slug: p.assistant_slug, tool_name: p.tool_name, allowed: p.allowed }));
        return { rows };
      }
      // Tools fallback (used if TOOL_DEFINITIONS export is missing)
      if (sql.startsWith("SELECT name FROM tools")) {
        return { rows: [{ name: "web_fetch" }, { name: "code_execute" }, { name: "file_write" }] };
      }
      // setTaskBlocked: error_details write
      if (sql.startsWith("UPDATE tasks SET error_details = $1 WHERE id = $2")) {
        const [details, id] = (params ?? []) as [string, string];
        dbState.errorDetailsWrites.push({ id, error_details: details });
        return { rows: [], rowCount: 1 };
      }
      // setTaskPhase: SELECT prior phase
      if (sql.startsWith("SELECT lifecycle_phase FROM tasks")) {
        const [id] = (params ?? []) as [string];
        const p = dbState.taskPhases.get(id);
        return { rows: p ? [{ lifecycle_phase: p.lifecycle_phase }] : [{ lifecycle_phase: "execute" }] };
      }
      // setTaskPhase: dual-column UPDATE (blocked has a status mapping)
      if (sql.startsWith("UPDATE tasks SET lifecycle_phase = $1, status = $2")) {
        const [phase, status, id] = (params ?? []) as [string, string, string];
        dbState.taskPhases.set(id, { lifecycle_phase: phase, status });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    pool: { end: async () => {} },
  },
});

const wsEvents: Array<{ type: string; task_id: string; data: Record<string, unknown> }> = [];
mock.module("../lib/websocket.js", {
  namedExports: {
    broadcastEvent: (e: { type: string; task_id: string; data: Record<string, unknown> }) => {
      wsEvents.push(e);
    },
    initWebSocket: () => null,
  },
});

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
});

// Mock the registry import. The preflight loads TOOL_DEFINITIONS via
// dynamic import; we expose a fixed set so the helper has a stable
// canonical name set without pulling in the full registry surface.
mock.module("../lib/tools/registry.js", {
  namedExports: {
    TOOL_DEFINITIONS: {
      web_fetch: {},
      code_execute: {},
      file_write: {},
      file_read: {},
    },
  },
});

function reset(): void {
  dbState.agents.length = 0;
  dbState.perms.length = 0;
  dbState.errorDetailsWrites.length = 0;
  dbState.taskPhases.clear();
  wsEvents.length = 0;
}

async function freshPreflight(): Promise<typeof import("../lib/agents/capability-preflight.js")> {
  return import(`../lib/agents/capability-preflight.js?t=${Date.now()}-${Math.random()}`);
}

// ── (a) clean state ───────────────────────────────────────────────────────
test("(a) clean state returns ok=true with usable_tools populated", async () => {
  reset();
  dbState.agents.push({ slug: "research", enabled: true, assistant_slug: "researcher", tools: ["web_fetch"] });
  dbState.perms.push({ assistant_slug: "researcher", tool_name: "web_fetch", allowed: true });
  const m = await freshPreflight();
  const result = await m.runCapabilityPreflight("run-1", "task-1", "research");
  assert.equal(result.ok, true);
  assert.deepEqual(result.usable_tools, ["web_fetch"]);
  assert.equal(result.violations.length, 0);
  assert.equal(wsEvents.length, 0); // No trust prompt on clean state
});

// ── (b) tool missing from registry → blocked + trust event ────────────────
test("(b) tool missing from registry blocks the run and emits trust_prompt_required", async () => {
  reset();
  dbState.agents.push({ slug: "research", enabled: true, assistant_slug: "researcher", tools: ["web_search"] });
  // No perm needed - registry violation suppresses the grant check.
  const m = await freshPreflight();
  const result = await m.runCapabilityPreflight("run-2", "task-2", "research");
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].kind, "agent_tool_not_in_registry");

  // Trust event emitted
  const trust = wsEvents.find((e) => e.type === "trust_prompt_required");
  assert.ok(trust, "expected trust_prompt_required event");
  if (trust) {
    assert.equal(trust.task_id, "task-2");
    assert.equal(trust.data.kind, "capability_gap");
    assert.deepEqual(trust.data.options, ["elevate_grant", "replan_without_tool", "abort"]);
  }

  // BlockedReport persisted via setTaskBlocked
  assert.equal(dbState.errorDetailsWrites.length, 1);
  const persisted = JSON.parse(dbState.errorDetailsWrites[0].error_details);
  assert.equal(persisted.reason, "capability_gap");
  assert.equal(persisted.phase, "preflight");
  assert.equal(persisted.blocked, true);

  // lifecycle_phase flipped to 'blocked'
  const phaseRow = dbState.taskPhases.get("task-2");
  assert.ok(phaseRow);
  if (phaseRow) {
    assert.equal(phaseRow.lifecycle_phase, "blocked");
    assert.equal(phaseRow.status, "blocked");
  }
});

// ── (c) tool granted but assistant lacks permission ───────────────────────
test("(c) tool exists but assistant lacks grant blocks with capability_gap", async () => {
  reset();
  dbState.agents.push({ slug: "research", enabled: true, assistant_slug: "researcher", tools: ["web_fetch"] });
  // No perm row for researcher↔web_fetch.
  const m = await freshPreflight();
  const result = await m.runCapabilityPreflight("run-3", "task-3", "research");
  assert.equal(result.ok, false);
  assert.equal(result.violations[0].kind, "agent_tool_not_granted_to_assistant");

  const trust = wsEvents.find((e) => e.type === "trust_prompt_required");
  assert.ok(trust);
  if (trust) {
    assert.equal(trust.data.kind, "capability_gap");
  }
});

// ── (d) agent slug doesn't resolve → blocked ──────────────────────────────
test("(d) unknown agent slug returns blocked with synthetic violation", async () => {
  reset();
  // No agent inserted.
  const m = await freshPreflight();
  const result = await m.runCapabilityPreflight("run-4", "task-4", "ghost-agent");
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  // Trust event still fires so the user sees something.
  assert.ok(wsEvents.some((e) => e.type === "trust_prompt_required"));
});

// ── (e) trust event carries documented options array ─────────────────────
test("(e) trust event options array matches the documented surface", async () => {
  reset();
  dbState.agents.push({ slug: "research", enabled: true, assistant_slug: "researcher", tools: ["bogus_tool"] });
  const m = await freshPreflight();
  await m.runCapabilityPreflight("run-5", "task-5", "research");
  const trust = wsEvents.find((e) => e.type === "trust_prompt_required");
  assert.ok(trust);
  if (trust) {
    const opts = trust.data.options as string[];
    assert.ok(opts.includes("elevate_grant"));
    assert.ok(opts.includes("replan_without_tool"));
    assert.ok(opts.includes("abort"));
    assert.equal(opts.length, 3);
  }
});
