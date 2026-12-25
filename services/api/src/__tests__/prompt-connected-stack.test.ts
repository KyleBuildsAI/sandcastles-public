/**
 * Library tests for services/api/src/lib/prompt/connected-stack.ts.
 *
 * Not a route - there is no Express router. The module's ONLY I/O dependency
 * is `query` from ../db.js, which we mock BEFORE a cache-busting dynamic import
 * (the `?t=` technique from wallets-routes.test.ts / skills-lib.test.ts). The
 * sole export `renderConnectedStack` fans out to three private queries
 * (listAllowedTools, listAssistantMcps, listSpawnableAgents) plus a pure
 * `truncate` helper (kept REAL for free coverage). We drive every branch via a
 * SQL-matching fake and assert the rendered text + the exact SQL/params issued.
 *
 * MOCKED: ../db.js (query). Everything else (string assembly, truncate) is
 * pure and runs for real.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the db mock ───────────────────────────────

interface ToolRow {
  name: string;
  description: string;
}
interface McpRow {
  name: string;
  description: string;
  category: string;
  status: string;
}
interface AgentRow {
  slug: string;
  description: string | null;
}

interface State {
  sqlCalls: Array<{ sql: string; params: unknown[] }>;
  // Per-assistant (tool_permissions JOIN) rows, keyed by assistantId.
  scopedTools: Record<string, ToolRow[]>;
  // Global fallback "SELECT name, description FROM tools" rows.
  globalTools: ToolRow[];
  // Per-assistant MCP rows, keyed by assistantId.
  scopedMcps: Record<string, McpRow[]>;
  // Global fallback MCP rows.
  globalMcps: McpRow[];
  agents: AgentRow[];
  // When set, the matching query path throws instead of returning rows.
  throwOnScopedTools: boolean;
  throwOnGlobalTools: boolean;
  throwOnScopedMcps: boolean;
  throwOnGlobalMcps: boolean;
  throwOnAgents: boolean;
}

const S: State = {
  sqlCalls: [],
  scopedTools: {},
  globalTools: [],
  scopedMcps: {},
  globalMcps: [],
  agents: [],
  throwOnScopedTools: false,
  throwOnGlobalTools: false,
  throwOnScopedMcps: false,
  throwOnGlobalMcps: false,
  throwOnAgents: false,
};

function reset(): void {
  S.sqlCalls = [];
  S.scopedTools = {};
  S.globalTools = [];
  S.scopedMcps = {};
  S.globalMcps = [];
  S.agents = [];
  S.throwOnScopedTools = false;
  S.throwOnGlobalTools = false;
  S.throwOnScopedMcps = false;
  S.throwOnGlobalMcps = false;
  S.throwOnAgents = false;
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// ─── db.js - SQL-matching fake ────────────────────────────────────────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    testConnection: async () => {},
    query: async (sql: string, params: unknown[] = []) => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      // listAllowedTools - scoped (tool_permissions JOIN tools)
      if (s.includes("FROM tools t") && s.includes("JOIN tool_permissions tp")) {
        if (S.throwOnScopedTools) throw new Error("scoped tools boom");
        const assistantId = params[0] as string;
        return { rows: S.scopedTools[assistantId] ?? [] };
      }
      // listAllowedTools - global fallback
      if (s.startsWith("SELECT name, description FROM tools WHERE enabled = true")) {
        if (S.throwOnGlobalTools) throw new Error("global tools boom");
        return { rows: S.globalTools };
      }
      // listAssistantMcps - scoped (assistant_mcp_servers JOIN mcp_servers)
      if (s.includes("FROM mcp_servers m") && s.includes("JOIN assistant_mcp_servers ams")) {
        if (S.throwOnScopedMcps) throw new Error("scoped mcps boom");
        const assistantId = params[0] as string;
        return { rows: S.scopedMcps[assistantId] ?? [] };
      }
      // listAssistantMcps - global fallback
      if (s.startsWith("SELECT name, description, category, status FROM mcp_servers WHERE enabled = true")) {
        if (S.throwOnGlobalMcps) throw new Error("global mcps boom");
        return { rows: S.globalMcps };
      }
      // listSpawnableAgents
      if (s.startsWith("SELECT slug, description FROM agents WHERE enabled = true")) {
        if (S.throwOnAgents) throw new Error("agents boom");
        return { rows: S.agents };
      }
      return { rows: [] };
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type ConnectedStackModule = typeof import("../lib/prompt/connected-stack.js");
async function load(): Promise<ConnectedStackModule> {
  return import(`../lib/prompt/connected-stack.js?t=${Date.now()}-${Math.random()}`) as Promise<ConnectedStackModule>;
}

const RULE = "═".repeat(60);

function tool(name: string, description = ""): ToolRow {
  return { name, description };
}
function mcp(over: Partial<McpRow> = {}): McpRow {
  return { name: "ctx7", description: "", category: "docs", status: "connected", ...over };
}
function agent(slug: string, description: string | null = null): AgentRow {
  return { slug, description };
}

// ════════════════════════════════════════════════════════════════════════════
// Header - always present and authoritative
// ════════════════════════════════════════════════════════════════════════════

test("renderConnectedStack - always emits the authoritative header + closing guidance", async () => {
  reset();
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes(`${RULE}\nCONNECTED STACK\n${RULE}`));
  assert.ok(out.includes("This is the live registry of capabilities you can invoke right now."));
  assert.ok(out.includes('If a user asks "what\'s connected?"'));
  // Sections are joined with a blank line between them.
  assert.ok(out.includes("\n\n"));
});

test("renderConnectedStack - fans out all three queries in parallel with the assistantId", async () => {
  reset();
  const mod = await load();
  await mod.renderConnectedStack({ assistantId: "asst-xyz" });
  // Scoped tools query carried the assistantId as $1.
  const toolsCall = S.sqlCalls.find((c) => norm(c.sql).includes("JOIN tool_permissions tp"));
  assert.ok(toolsCall);
  assert.deepEqual(toolsCall!.params, ["asst-xyz"]);
  // Scoped MCP query carried the assistantId as $1.
  const mcpCall = S.sqlCalls.find((c) => norm(c.sql).includes("JOIN assistant_mcp_servers ams"));
  assert.ok(mcpCall);
  assert.deepEqual(mcpCall!.params, ["asst-xyz"]);
  // Agents query takes no params.
  const agentCall = S.sqlCalls.find((c) => norm(c.sql).startsWith("SELECT slug, description FROM agents"));
  assert.ok(agentCall);
});

// ════════════════════════════════════════════════════════════════════════════
// TOOLS section - populated / empty / fallback / truncation
// ════════════════════════════════════════════════════════════════════════════

test("renderConnectedStack - scoped tools present → TOOLS section lists names + descriptions", async () => {
  reset();
  S.scopedTools["a-1"] = [
    tool("web_search", "Search the web"),
    tool("file_write", ""), // no description → no em-dash suffix
  ];
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("TOOLS (2 callable)"));
  assert.ok(out.includes("  - web_search - Search the web"));
  // Empty description renders the bare name with no separator.
  assert.ok(out.includes("  - file_write\n"));
  assert.ok(out.includes("Call any tool by name with its parameters."));
  // No global fallback query was issued (scoped rows were non-empty).
  assert.equal(
    S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT name, description FROM tools WHERE enabled = true")),
    false,
  );
});

test("renderConnectedStack - no scoped tools → falls back to globally-enabled tools", async () => {
  reset();
  S.scopedTools["a-1"] = []; // empty → triggers fallback
  S.globalTools = [tool("memory_search", "Search memory")];
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("TOOLS (1 callable)"));
  assert.ok(out.includes("  - memory_search - Search memory"));
  // The fallback query WAS issued.
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT name, description FROM tools WHERE enabled = true")));
});

test("renderConnectedStack - no scoped + no global tools → empty-state TOOLS guidance", async () => {
  reset();
  S.scopedTools["a-1"] = [];
  S.globalTools = [];
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("(none allowed for this assistant"));
  assert.ok(out.includes("only skill_load and skill_resource"));
  // The "(N callable)" header is NOT present in the empty branch.
  assert.equal(out.includes("callable)"), false);
});

test("renderConnectedStack - scoped tools query throws → swallowed to [] → empty TOOLS state", async () => {
  reset();
  S.throwOnScopedTools = true;
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  // catch returns [] → empty branch, and no global fallback was reached.
  assert.ok(out.includes("(none allowed for this assistant"));
  assert.equal(
    S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT name, description FROM tools WHERE enabled = true")),
    false,
  );
});

test("renderConnectedStack - global fallback query throws → swallowed to [] → empty TOOLS state", async () => {
  reset();
  S.scopedTools["a-1"] = []; // force fallback
  S.throwOnGlobalTools = true; // fallback then throws → catch → []
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("(none allowed for this assistant"));
});

test("renderConnectedStack - long tool description is truncated to 140 chars with an ellipsis", async () => {
  reset();
  const longDesc = "x".repeat(200);
  S.scopedTools["a-1"] = [tool("big_tool", longDesc)];
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  // truncate(s, 140) → slice(0, 139).trimEnd() + "…" → 139 'x' + ellipsis.
  const expected = "x".repeat(139) + "…";
  assert.ok(out.includes(`  - big_tool - ${expected}`));
  // The full 200-char string is NOT present verbatim.
  assert.equal(out.includes("x".repeat(200)), false);
});

// ════════════════════════════════════════════════════════════════════════════
// MCP SERVERS section - populated / empty / fallback / truncation
// ════════════════════════════════════════════════════════════════════════════

test("renderConnectedStack - scoped MCPs present → MCP section lists name [category] (status)", async () => {
  reset();
  S.scopedMcps["a-1"] = [
    mcp({ name: "gmail", category: "email", status: "connected", description: "Send mail" }),
    mcp({ name: "drive", category: "files", status: "degraded", description: "" }), // no desc suffix
  ];
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("MCP SERVERS (2 connected)"));
  assert.ok(out.includes("  - gmail [email] (connected) - Send mail"));
  assert.ok(out.includes("  - drive [files] (degraded)\n"));
  assert.ok(out.includes("MCP servers expose their own tools."));
  // No global MCP fallback query was issued.
  assert.equal(
    S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT name, description, category, status FROM mcp_servers WHERE enabled = true")),
    false,
  );
});

test("renderConnectedStack - no scoped MCPs → falls back to globally-enabled MCPs", async () => {
  reset();
  S.scopedMcps["a-1"] = [];
  S.globalMcps = [mcp({ name: "ctx7", category: "docs", status: "connected", description: "Docs lookup" })];
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("MCP SERVERS (1 connected)"));
  assert.ok(out.includes("  - ctx7 [docs] (connected) - Docs lookup"));
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT name, description, category, status FROM mcp_servers WHERE enabled = true")));
});

test("renderConnectedStack - no scoped + no global MCPs → empty-state MCP guidance", async () => {
  reset();
  S.scopedMcps["a-1"] = [];
  S.globalMcps = [];
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("(no MCP servers attached to this assistant"));
  assert.ok(out.includes("connect one from /mcp in the dashboard"));
});

test("renderConnectedStack - scoped MCP query throws → swallowed to [] → empty MCP state", async () => {
  reset();
  S.throwOnScopedMcps = true;
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("(no MCP servers attached to this assistant"));
  assert.equal(
    S.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT name, description, category, status FROM mcp_servers WHERE enabled = true")),
    false,
  );
});

test("renderConnectedStack - global MCP fallback throws → swallowed to [] → empty MCP state", async () => {
  reset();
  S.scopedMcps["a-1"] = [];
  S.throwOnGlobalMcps = true;
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("(no MCP servers attached to this assistant"));
});

test("renderConnectedStack - long MCP description is truncated to 140 chars", async () => {
  reset();
  S.scopedMcps["a-1"] = [mcp({ name: "verbose", category: "x", status: "connected", description: "y".repeat(160) })];
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  const expected = "y".repeat(139) + "…";
  assert.ok(out.includes(`  - verbose [x] (connected) - ${expected}`));
});

// ════════════════════════════════════════════════════════════════════════════
// AGENTS section - populated / empty / >30 cap / throw / truncation
// ════════════════════════════════════════════════════════════════════════════

test("renderConnectedStack - agents present → AGENTS section lists slug + description", async () => {
  reset();
  S.agents = [agent("researcher", "Does research"), agent("coder", null)];
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("AGENTS (2 spawnable)"));
  assert.ok(out.includes("  - researcher - Does research"));
  // null description → bare slug, no em-dash.
  assert.ok(out.includes("  - coder\n"));
  assert.ok(out.includes("Delegate to an agent for autonomous multi-step work."));
  // No "more" line for <= 30 agents.
  assert.equal(out.includes("more"), false);
});

test("renderConnectedStack - no agents → empty-state AGENTS guidance", async () => {
  reset();
  S.agents = [];
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("(no agents enabled"));
  assert.ok(out.includes("see /agents to register one"));
});

test("renderConnectedStack - agents query throws → swallowed to [] → empty AGENTS state", async () => {
  reset();
  S.throwOnAgents = true;
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("(no agents enabled"));
});

test("renderConnectedStack - more than 30 agents → caps the list at 30 and shows the overflow count", async () => {
  reset();
  // 35 agents → slice(0, 30) listed, "…5 more" appended.
  S.agents = Array.from({ length: 35 }, (_unused, i) => agent(`agent-${i}`, `desc ${i}`));
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("AGENTS (35 spawnable)"));
  // First 30 present; agent-29 listed, agent-30 NOT individually listed.
  assert.ok(out.includes("  - agent-29 - desc 29"));
  assert.equal(out.includes("  - agent-30 - desc 30"), false);
  assert.ok(out.includes("…5 more"));
});

test("renderConnectedStack - exactly 30 agents → no overflow line", async () => {
  reset();
  S.agents = Array.from({ length: 30 }, (_unused, i) => agent(`a${i}`, null));
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("AGENTS (30 spawnable)"));
  assert.equal(out.includes("more"), false);
});

test("renderConnectedStack - long agent description is truncated to 120 chars", async () => {
  reset();
  S.agents = [agent("chatty", "z".repeat(150))];
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  // Agents use truncate(desc, 120) → 119 chars + ellipsis.
  const expected = "z".repeat(119) + "…";
  assert.ok(out.includes(`  - chatty - ${expected}`));
});

// ════════════════════════════════════════════════════════════════════════════
// truncate edge - description shorter than the limit is left intact (no ellipsis)
// ════════════════════════════════════════════════════════════════════════════

test("renderConnectedStack - short descriptions are not truncated (no ellipsis added)", async () => {
  reset();
  S.scopedTools["a-1"] = [tool("t", "short")];
  S.agents = [agent("g", "tiny")];
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  assert.ok(out.includes("  - t - short"));
  assert.ok(out.includes("  - g - tiny"));
  // No ellipsis anywhere in the populated, short-description sections.
  assert.equal(out.includes("short…"), false);
  assert.equal(out.includes("tiny…"), false);
});

// ════════════════════════════════════════════════════════════════════════════
// Full populated render - all three sections + ordering
// ════════════════════════════════════════════════════════════════════════════

test("renderConnectedStack - all sections populated render in tools→mcps→agents order", async () => {
  reset();
  S.scopedTools["a-1"] = [tool("web_fetch", "Fetch a URL")];
  S.scopedMcps["a-1"] = [mcp({ name: "cal", category: "calendar", status: "connected", description: "Calendar" })];
  S.agents = [agent("worker", "A worker")];
  const mod = await load();
  const out = await mod.renderConnectedStack({ assistantId: "a-1" });
  const toolsIdx = out.indexOf("TOOLS (1 callable)");
  const mcpIdx = out.indexOf("MCP SERVERS (1 connected)");
  const agentsIdx = out.indexOf("AGENTS (1 spawnable)");
  assert.ok(toolsIdx > 0);
  assert.ok(mcpIdx > toolsIdx);
  assert.ok(agentsIdx > mcpIdx);
  // Closing guidance comes last.
  assert.ok(out.indexOf('If a user asks "what\'s connected?"') > agentsIdx);
});
