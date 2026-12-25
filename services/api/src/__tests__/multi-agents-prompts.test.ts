/**
 * Library tests for services/api/src/lib/multi-agents/prompts.ts.
 *
 * Not a route - there is no Express router. The harness mocks the SOLE I/O
 * dependency (`query` from ../db.js) BEFORE a cache-busting dynamic import
 * (the `?t=` technique from wallets-routes.test.ts), then calls each exported
 * builder directly and asserts the rendered prompt string + the SQL the
 * private helpers issued.
 *
 * The three exports drive the four private helpers:
 *   - buildOrchestratorSystemPrompt → listSkillsIndex + renderGlobalConnectedStack
 *     + (optionally) recentConversation
 *   - buildPlannerSystemPrompt      → listSkillsIndex
 *   - buildBuilderSystemPrompt      → listSkillsIndex
 *
 * The pure `truncate` helper is kept REAL (exercised via long descriptions /
 * message content). Every DB call is SQL-matched; each helper's try/catch
 * swallow-default ("") branch is exercised by routing the matching SQL to throw.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the db.js mock ────────────────────────────

interface QueryRow {
  [key: string]: unknown;
}

interface State {
  sqlCalls: Array<{ sql: string; params: unknown[] }>;
  // Per-table canned result sets keyed by the table the SELECT targets.
  skillsRows: QueryRow[];
  messagesRows: QueryRow[];
  toolsRows: QueryRow[];
  mcpRows: QueryRow[];
  agentsRows: QueryRow[];
  // Which logical query should reject (to hit the swallow-default catch).
  throwOn: {
    skills: boolean;
    messages: boolean;
    tools: boolean;
    mcps: boolean;
    agents: boolean;
  };
}

const S: State = {
  sqlCalls: [],
  skillsRows: [],
  messagesRows: [],
  toolsRows: [],
  mcpRows: [],
  agentsRows: [],
  throwOn: { skills: false, messages: false, tools: false, mcps: false, agents: false },
};

function reset(): void {
  S.sqlCalls = [];
  S.skillsRows = [];
  S.messagesRows = [];
  S.toolsRows = [];
  S.mcpRows = [];
  S.agentsRows = [];
  S.throwOn = { skills: false, messages: false, tools: false, mcps: false, agents: false };
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// ─── db.js - SQL-matching fake ────────────────────────────────────────────────
// prompts.ts imports ONLY { query }. The default export (pool) is irrelevant to
// this module but we still surface it so the mocked module shape mirrors db.js.

mock.module("../lib/db.js", {
  defaultExport: { end: async (): Promise<void> => {} },
  namedExports: {
    pool: { end: async (): Promise<void> => {} },
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: QueryRow[] }> => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      // listSkillsIndex
      if (s.startsWith("SELECT name, description FROM skills")) {
        if (S.throwOn.skills) throw new Error("skills boom");
        return { rows: S.skillsRows };
      }
      // recentConversation
      if (s.startsWith("SELECT role, content FROM messages")) {
        if (S.throwOn.messages) throw new Error("messages boom");
        return { rows: S.messagesRows };
      }
      // renderGlobalConnectedStack - tools
      if (s.startsWith("SELECT name, description FROM tools")) {
        if (S.throwOn.tools) throw new Error("tools boom");
        return { rows: S.toolsRows };
      }
      // renderGlobalConnectedStack - mcp_servers
      if (s.startsWith("SELECT name, description, status FROM mcp_servers")) {
        if (S.throwOn.mcps) throw new Error("mcps boom");
        return { rows: S.mcpRows };
      }
      // renderGlobalConnectedStack - agents
      if (s.startsWith("SELECT slug, description FROM agents")) {
        if (S.throwOn.agents) throw new Error("agents boom");
        return { rows: S.agentsRows };
      }
      return { rows: [] };
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type PromptsModule = typeof import("../lib/multi-agents/prompts.js");
async function load(): Promise<PromptsModule> {
  return import(`../lib/multi-agents/prompts.js?t=${Date.now()}-${Math.random()}`) as Promise<PromptsModule>;
}

// Convenience accessors over the captured SQL calls.
const findSql = (prefix: string): { sql: string; params: unknown[] } | undefined =>
  S.sqlCalls.find((c) => norm(c.sql).startsWith(prefix));
const hasSql = (substr: string): boolean => S.sqlCalls.some((c) => norm(c.sql).includes(substr));

// ════════════════════════════════════════════════════════════════════════════
// buildBuilderSystemPrompt - simplest export: just listSkillsIndex
// ════════════════════════════════════════════════════════════════════════════

test("buildBuilderSystemPrompt - no skills → role header + rules, no SKILLS INDEX section", async () => {
  reset();
  S.skillsRows = [];
  const mod = await load();
  const out = await mod.buildBuilderSystemPrompt();
  assert.match(out, /ROLE: BUILDER/);
  assert.match(out, /You receive ONE instruction/);
  // empty skills index → section omitted
  assert.equal(/SKILLS INDEX/.test(out), false);
  // the enabled-skills query was issued
  const call = findSql("SELECT name, description FROM skills");
  assert.ok(call);
  assert.ok(norm(call!.sql).includes("WHERE enabled = true"));
});

test("buildBuilderSystemPrompt - skills present render under SKILLS INDEX with descriptions", async () => {
  reset();
  S.skillsRows = [
    { name: "alpha", description: "does alpha" },
    { name: "beta", description: null },
  ];
  const mod = await load();
  const out = await mod.buildBuilderSystemPrompt();
  assert.match(out, /SKILLS INDEX/);
  // with description → "name - description"
  assert.match(out, /- alpha - does alpha/);
  // null description → bare name, no em-dash separator
  assert.match(out, /- beta(?! -)/);
});

test("buildBuilderSystemPrompt - query throws → skills index swallowed to empty (no section)", async () => {
  reset();
  S.throwOn.skills = true;
  const mod = await load();
  const out = await mod.buildBuilderSystemPrompt();
  assert.match(out, /ROLE: BUILDER/);
  assert.equal(/SKILLS INDEX/.test(out), false);
});

// ════════════════════════════════════════════════════════════════════════════
// buildPlannerSystemPrompt - also listSkillsIndex only
// ════════════════════════════════════════════════════════════════════════════

test("buildPlannerSystemPrompt - role header + rules, skills index when present", async () => {
  reset();
  S.skillsRows = [{ name: "plan-skill", description: "planning helper" }];
  const mod = await load();
  const out = await mod.buildPlannerSystemPrompt();
  assert.match(out, /ROLE: PLANNER/);
  assert.match(out, /Decompose it into an ordered list/);
  assert.match(out, /SKILLS INDEX/);
  assert.match(out, /- plan-skill - planning helper/);
});

test("buildPlannerSystemPrompt - empty skills → no SKILLS INDEX section", async () => {
  reset();
  S.skillsRows = [];
  const mod = await load();
  const out = await mod.buildPlannerSystemPrompt();
  assert.match(out, /ROLE: PLANNER/);
  assert.equal(/SKILLS INDEX/.test(out), false);
});

// ════════════════════════════════════════════════════════════════════════════
// listSkillsIndex truncate branch (description > 120 chars) - via the builder
// ════════════════════════════════════════════════════════════════════════════

test("buildBuilderSystemPrompt - long skill description is truncated with an ellipsis (truncate >n branch)", async () => {
  reset();
  const longDesc = "x".repeat(200);
  S.skillsRows = [{ name: "longskill", description: longDesc }];
  const mod = await load();
  const out = await mod.buildBuilderSystemPrompt();
  // truncate(desc, 120) → slice(0, 119).trimEnd() + "…"
  assert.match(out, /…/);
  assert.match(out, new RegExp(`- longskill - ${"x".repeat(119)}…`));
  // and the original full-length string must NOT appear verbatim
  assert.equal(out.includes("x".repeat(200)), false);
});

test("buildBuilderSystemPrompt - short skill description kept verbatim (truncate <=n branch)", async () => {
  reset();
  S.skillsRows = [{ name: "shortskill", description: "tiny" }];
  const mod = await load();
  const out = await mod.buildBuilderSystemPrompt();
  assert.match(out, /- shortskill - tiny/);
  assert.equal(out.includes("…"), false);
});

// ════════════════════════════════════════════════════════════════════════════
// buildOrchestratorSystemPrompt - full fan-out (skills + stack + history)
// ════════════════════════════════════════════════════════════════════════════

test("buildOrchestratorSystemPrompt - null conversationId → no history query, no RECENT CONVERSATION", async () => {
  reset();
  S.skillsRows = [{ name: "s1", description: "d1" }];
  // tools/mcps/agents empty → CONNECTED STACK still renders its header only
  const mod = await load();
  const out = await mod.buildOrchestratorSystemPrompt({ conversationId: null, userPrompt: "hello" });
  assert.match(out, /ROLE: ORCHESTRATOR/);
  assert.match(out, /You receive the user's prompt with full project context/);
  // history skipped entirely - no messages query
  assert.equal(hasSql("FROM messages"), false);
  assert.equal(/RECENT CONVERSATION/.test(out), false);
  // skills section present
  assert.match(out, /SKILLS INDEX/);
  assert.match(out, /- s1 - d1/);
});

test("buildOrchestratorSystemPrompt - conversationId present renders RECENT CONVERSATION (oldest-first)", async () => {
  reset();
  // db returns DESC-ordered; the helper .reverse()s to oldest-first.
  S.messagesRows = [
    { role: "assistant", content: "newest reply" },
    { role: "user", content: "older question" },
  ];
  const mod = await load();
  const out = await mod.buildOrchestratorSystemPrompt({ conversationId: "conv-1", userPrompt: "p" });
  assert.match(out, /RECENT CONVERSATION/);
  // roles upcased; reversed so the user line precedes the assistant line.
  const userIdx = out.indexOf("USER: older question");
  const asstIdx = out.indexOf("ASSISTANT: newest reply");
  assert.ok(userIdx >= 0 && asstIdx >= 0);
  assert.ok(userIdx < asstIdx, "messages should be oldest-first after reverse()");
  // messages query carried the conversation id + limit 10.
  const call = findSql("SELECT role, content FROM messages");
  assert.ok(call);
  assert.deepEqual(call!.params, ["conv-1", 10]);
});

test("buildOrchestratorSystemPrompt - empty messages rows → no RECENT CONVERSATION section", async () => {
  reset();
  S.messagesRows = [];
  const mod = await load();
  const out = await mod.buildOrchestratorSystemPrompt({ conversationId: "conv-empty", userPrompt: "p" });
  // query issued but returned nothing → recentConversation returns "" → omitted
  assert.ok(findSql("SELECT role, content FROM messages"));
  assert.equal(/RECENT CONVERSATION/.test(out), false);
});

test("buildOrchestratorSystemPrompt - long message content is truncated to 400 chars + ellipsis", async () => {
  reset();
  const longContent = "y".repeat(500);
  S.messagesRows = [{ role: "user", content: longContent }];
  const mod = await load();
  const out = await mod.buildOrchestratorSystemPrompt({ conversationId: "c", userPrompt: "p" });
  // truncate(content, 400) → slice(0, 399) + "…"
  assert.match(out, new RegExp(`USER: ${"y".repeat(399)}…`));
  assert.equal(out.includes("y".repeat(500)), false);
});

test("buildOrchestratorSystemPrompt - messages query throws → history swallowed (no section, run continues)", async () => {
  reset();
  S.throwOn.messages = true;
  S.skillsRows = [{ name: "still-here", description: "ok" }];
  const mod = await load();
  const out = await mod.buildOrchestratorSystemPrompt({ conversationId: "c", userPrompt: "p" });
  assert.equal(/RECENT CONVERSATION/.test(out), false);
  // the rest of the prompt still assembled (skills section survived)
  assert.match(out, /- still-here - ok/);
});

// ════════════════════════════════════════════════════════════════════════════
// renderGlobalConnectedStack - all three sub-sections, each present/absent
// ════════════════════════════════════════════════════════════════════════════

test("buildOrchestratorSystemPrompt - CONNECTED STACK renders tools, mcps, and agents with counts", async () => {
  reset();
  S.toolsRows = [
    { name: "file_write", description: "write a file" },
    { name: "web_search", description: null },
  ];
  S.mcpRows = [{ name: "fs-server", description: "filesystem", status: "running" }];
  S.agentsRows = [
    { slug: "researcher", description: "digs facts" },
    { slug: "writer", description: null },
  ];
  const mod = await load();
  const out = await mod.buildOrchestratorSystemPrompt({ conversationId: null, userPrompt: "p" });
  assert.match(out, /CONNECTED STACK \(global\)/);
  // tools section with count + entries (null desc → bare name)
  assert.match(out, /TOOLS \(2\)/);
  assert.match(out, /- file_write - write a file/);
  assert.match(out, /- web_search(?! -)/);
  // mcp section with status in parens
  assert.match(out, /MCP SERVERS \(1\)/);
  assert.match(out, /- fs-server \(running\)/);
  // agents section by slug
  assert.match(out, /AGENTS \(2\)/);
  assert.match(out, /- researcher - digs facts/);
  assert.match(out, /- writer(?! -)/);
});

test("buildOrchestratorSystemPrompt - empty tools/mcps/agents → only CONNECTED STACK header, no sub-sections", async () => {
  reset();
  S.toolsRows = [];
  S.mcpRows = [];
  S.agentsRows = [];
  const mod = await load();
  const out = await mod.buildOrchestratorSystemPrompt({ conversationId: null, userPrompt: "p" });
  // header still emitted (sections array seeded with the header), but no row lines
  assert.match(out, /CONNECTED STACK \(global\)/);
  assert.equal(/TOOLS \(/.test(out), false);
  assert.equal(/MCP SERVERS \(/.test(out), false);
  assert.equal(/AGENTS \(/.test(out), false);
});

test("buildOrchestratorSystemPrompt - long tool + agent descriptions are truncated (120 / 100)", async () => {
  reset();
  S.toolsRows = [{ name: "bigtool", description: "t".repeat(300) }];
  S.agentsRows = [{ slug: "bigagent", description: "a".repeat(300) }];
  const mod = await load();
  const out = await mod.buildOrchestratorSystemPrompt({ conversationId: null, userPrompt: "p" });
  // tool truncate(desc, 120) → 119 chars + ellipsis
  assert.match(out, new RegExp(`- bigtool - ${"t".repeat(119)}…`));
  // agent truncate(desc, 100) → 99 chars + ellipsis
  assert.match(out, new RegExp(`- bigagent - ${"a".repeat(99)}…`));
});

test("buildOrchestratorSystemPrompt - stack query throws → CONNECTED STACK swallowed entirely", async () => {
  reset();
  // any of the three Promise.all queries rejecting takes the whole catch → ""
  S.throwOn.tools = true;
  S.skillsRows = [{ name: "skill-survives", description: "d" }];
  const mod = await load();
  const out = await mod.buildOrchestratorSystemPrompt({ conversationId: null, userPrompt: "p" });
  assert.equal(/CONNECTED STACK/.test(out), false);
  // skills index still assembled (independent Promise.all member)
  assert.match(out, /- skill-survives - d/);
});

test("buildOrchestratorSystemPrompt - mcps-only stack omits empty TOOLS/AGENTS sub-sections", async () => {
  reset();
  S.toolsRows = [];
  S.mcpRows = [{ name: "only-mcp", description: "x", status: "stopped" }];
  S.agentsRows = [];
  const mod = await load();
  const out = await mod.buildOrchestratorSystemPrompt({ conversationId: null, userPrompt: "p" });
  assert.match(out, /MCP SERVERS \(1\)/);
  assert.match(out, /- only-mcp \(stopped\)/);
  assert.equal(/TOOLS \(/.test(out), false);
  assert.equal(/AGENTS \(/.test(out), false);
});

// ════════════════════════════════════════════════════════════════════════════
// Full assembly - every section simultaneously present + section order
// ════════════════════════════════════════════════════════════════════════════

test("buildOrchestratorSystemPrompt - all sections present, ordered ROLE → CONVERSATION → SKILLS → STACK", async () => {
  reset();
  S.skillsRows = [{ name: "sk", description: "skdesc" }];
  S.messagesRows = [{ role: "user", content: "hi there" }];
  S.toolsRows = [{ name: "tool-a", description: "ta" }];
  S.mcpRows = [{ name: "mcp-a", description: "ma", status: "running" }];
  S.agentsRows = [{ slug: "agent-a", description: "aa" }];
  const mod = await load();
  const out = await mod.buildOrchestratorSystemPrompt({ conversationId: "c1", userPrompt: "p" });

  const roleIdx = out.indexOf("ROLE: ORCHESTRATOR");
  const convIdx = out.indexOf("RECENT CONVERSATION");
  const skillsIdx = out.indexOf("SKILLS INDEX");
  const stackIdx = out.indexOf("CONNECTED STACK (global)");
  assert.ok(roleIdx >= 0 && convIdx >= 0 && skillsIdx >= 0 && stackIdx >= 0);
  assert.ok(roleIdx < convIdx, "ROLE before RECENT CONVERSATION");
  assert.ok(convIdx < skillsIdx, "RECENT CONVERSATION before SKILLS INDEX");
  assert.ok(skillsIdx < stackIdx, "SKILLS INDEX before CONNECTED STACK");

  // All four queries fired (skills, messages, tools, mcps, agents).
  assert.ok(findSql("SELECT name, description FROM skills"));
  assert.ok(findSql("SELECT role, content FROM messages"));
  assert.ok(findSql("SELECT name, description FROM tools"));
  assert.ok(findSql("SELECT name, description, status FROM mcp_servers"));
  assert.ok(findSql("SELECT slug, description FROM agents"));
});
