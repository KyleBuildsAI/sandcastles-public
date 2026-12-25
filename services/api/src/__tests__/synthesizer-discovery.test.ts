/**
 * Library tests for services/api/src/lib/synthesizer/discovery.ts.
 *
 * Not a route - there is no Express router. The harness mocks the only I/O
 * dependency (db.js's `query`) BEFORE a cache-busting dynamic import (mirrors
 * the `?t=` technique from wallets-routes.test.ts's startApp), then calls each
 * exported function directly and asserts return shapes + mocked side-effects.
 *
 * REAL (kept for free coverage): the STATIC_NODES catalog, the `safe()` SQL
 * wrapper (incl. its try/catch swallow→[] path), and the pure
 * formatPaletteForPrompt renderer. MOCKED: db.js (a SQL-matching fake whose
 * per-table rows + per-table throw flags are driven from in-memory state).
 *
 * Exercised exports:
 *   enumeratePalette       - success (all six categories mapped + counts),
 *                            empty DB, per-table error swallow (safe→[]),
 *                            null/aliased-column handling, ordering passthrough.
 *   formatPaletteForPrompt - static-node subtype rendering, each category
 *                            section (empty→skipped, present→rendered),
 *                            description present/absent + >120 char truncation,
 *                            models section present/absent.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type { PaletteSnapshot } from "../lib/synthesizer/discovery.js";

// ─── Mutable shared state driven by the db mock ───────────────────────────────

interface QueryCall {
  sql: string;
  params: unknown[];
}

interface DbState {
  calls: QueryCall[];
  /** Per-table row payloads keyed by the table identifier in the FROM clause. */
  assistants: Array<Record<string, unknown>>;
  agents: Array<Record<string, unknown>>;
  tools: Array<Record<string, unknown>>;
  mcps: Array<Record<string, unknown>>;
  skills: Array<Record<string, unknown>>;
  models: Array<Record<string, unknown>>;
  /** Set of table identifiers whose query should throw (exercises safe→[]). */
  throwOn: Set<string>;
}

const S: DbState = {
  calls: [],
  assistants: [],
  agents: [],
  tools: [],
  mcps: [],
  skills: [],
  models: [],
  throwOn: new Set<string>(),
};

function reset(): void {
  S.calls = [];
  S.assistants = [];
  S.agents = [];
  S.tools = [];
  S.mcps = [];
  S.skills = [];
  S.models = [];
  S.throwOn = new Set<string>();
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// ─── db.js - SQL-matching fake ────────────────────────────────────────────────
// discovery.ts only ever calls query<Record<string, unknown>>(sql) and reads
// r.rows, so the fake returns { rows } shaped per the FROM table. A table flagged
// in S.throwOn rejects, which must be swallowed by discovery's safe() wrapper.

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      S.calls.push({ sql, params });
      const s = norm(sql);

      // model_registry has the distinctive enabled+favorited+working filter.
      if (s.includes("FROM model_registry")) {
        if (S.throwOn.has("model_registry")) throw new Error("boom model_registry");
        return { rows: S.models };
      }
      if (s.includes("FROM assistants")) {
        if (S.throwOn.has("assistants")) throw new Error("boom assistants");
        return { rows: S.assistants };
      }
      if (s.includes("FROM agents")) {
        if (S.throwOn.has("agents")) throw new Error("boom agents");
        return { rows: S.agents };
      }
      if (s.includes("FROM tools")) {
        if (S.throwOn.has("tools")) throw new Error("boom tools");
        return { rows: S.tools };
      }
      if (s.includes("FROM mcp_servers")) {
        if (S.throwOn.has("mcp_servers")) throw new Error("boom mcp_servers");
        return { rows: S.mcps };
      }
      if (s.includes("FROM skills")) {
        if (S.throwOn.has("skills")) throw new Error("boom skills");
        return { rows: S.skills };
      }
      return { rows: [] };
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type DiscoveryModule = typeof import("../lib/synthesizer/discovery.js");
async function load(): Promise<DiscoveryModule> {
  return import(`../lib/synthesizer/discovery.js?t=${Date.now()}-${Math.random()}`) as Promise<DiscoveryModule>;
}

// ─── helpers ──────────────────────────────────────────────────────────────────

function findCall(table: string): QueryCall | undefined {
  return S.calls.find((c) => norm(c.sql).includes(`FROM ${table}`));
}

// ════════════════════════════════════════════════════════════════════════════
// enumeratePalette
// ════════════════════════════════════════════════════════════════════════════

test("enumeratePalette - empty DB: all categories empty, static nodes intact, counts correct", async () => {
  reset();
  const mod = await load();
  const snap = await mod.enumeratePalette();

  // Static nodes always present (code-defined, no DB).
  assert.equal(snap.static_nodes.length, 10);
  assert.deepEqual(snap.assistants, []);
  assert.deepEqual(snap.agents, []);
  assert.deepEqual(snap.tools, []);
  assert.deepEqual(snap.mcps, []);
  assert.deepEqual(snap.skills, []);
  assert.deepEqual(snap.models, []);

  assert.deepEqual(snap.counts, {
    static_nodes: 10,
    assistants: 0,
    agents: 0,
    tools: 0,
    mcps: 0,
    skills: 0,
    models: 0,
  });

  // Six SELECTs issued (one per DB-bound category).
  assert.equal(S.calls.length, 6);
});

test("enumeratePalette - success: maps every category + applies expected SQL filters", async () => {
  reset();
  S.assistants = [{ slug: "asst-a", name: "Assistant A", description: "helps with A" }];
  S.agents = [{ slug: "agent-b", name: "Agent B", description: "does B" }];
  // tools/mcps alias name → slug (no slug column upstream); the mapper reads r.slug
  // which the SQL aliases, so the fake supplies slug already populated from name.
  S.tools = [{ slug: "calc", name: "calc", description: "calculator" }];
  S.mcps = [{ slug: "fs-mcp", name: "fs-mcp", description: "filesystem" }];
  S.skills = [{ slug: "skill-c", name: "Skill C", description: "skill desc" }];
  S.models = [{ name: "gpt-9", provider: "openai", tier: "frontier" }];

  const mod = await load();
  const snap = await mod.enumeratePalette();

  assert.deepEqual(snap.assistants, [{ slug: "asst-a", name: "Assistant A", description: "helps with A" }]);
  assert.deepEqual(snap.agents, [{ slug: "agent-b", name: "Agent B", description: "does B" }]);
  assert.deepEqual(snap.tools, [{ slug: "calc", name: "calc", description: "calculator" }]);
  assert.deepEqual(snap.mcps, [{ slug: "fs-mcp", name: "fs-mcp", description: "filesystem" }]);
  assert.deepEqual(snap.skills, [{ slug: "skill-c", name: "Skill C", description: "skill desc" }]);
  // models mapper renames name→slug, keeps provider+tier.
  assert.deepEqual(snap.models, [{ slug: "gpt-9", provider: "openai", tier: "frontier" }]);

  assert.deepEqual(snap.counts, {
    static_nodes: 10,
    assistants: 1,
    agents: 1,
    tools: 1,
    mcps: 1,
    skills: 1,
    models: 1,
  });

  // Verify the load-bearing WHERE filters reach the DB.
  assert.ok(norm(findCall("assistants")!.sql).includes("WHERE enabled = true"));
  assert.ok(norm(findCall("agents")!.sql).includes("WHERE enabled = true"));
  assert.ok(norm(findCall("tools")!.sql).includes("name AS slug"));
  assert.ok(norm(findCall("mcp_servers")!.sql).includes("name AS slug"));
  const modelSql = norm(findCall("model_registry")!.sql);
  assert.ok(modelSql.includes("enabled = true"));
  assert.ok(modelSql.includes("favorited = true"));
  assert.ok(modelSql.includes("health_status = 'working'"));
});

test("enumeratePalette - null description survives mapping (cast string|null)", async () => {
  reset();
  S.assistants = [{ slug: "n", name: "NullDesc", description: null }];
  const mod = await load();
  const snap = await mod.enumeratePalette();
  assert.equal(snap.assistants.length, 1);
  assert.equal(snap.assistants[0].description, null);
});

test("enumeratePalette - non-string slug/name coerced via String()", async () => {
  reset();
  // numeric-ish row values are coerced by the String() wrapping in the mapper.
  S.agents = [{ slug: 42, name: 7, description: "coerced" }];
  const mod = await load();
  const snap = await mod.enumeratePalette();
  assert.equal(snap.agents[0].slug, "42");
  assert.equal(snap.agents[0].name, "7");
});

test("enumeratePalette - one table throws → safe() swallows it, others unaffected", async () => {
  reset();
  S.throwOn.add("tools"); // tools query rejects
  S.assistants = [{ slug: "a", name: "A", description: "d" }];
  S.models = [{ name: "m", provider: "p", tier: "fast" }];
  const mod = await load();
  const snap = await mod.enumeratePalette();

  // The failing category degrades to [] without taking down the others.
  assert.deepEqual(snap.tools, []);
  assert.equal(snap.counts.tools, 0);
  assert.equal(snap.assistants.length, 1);
  assert.equal(snap.models.length, 1);
});

test("enumeratePalette - every table throws → fully-empty (but static) snapshot", async () => {
  reset();
  for (const t of ["assistants", "agents", "tools", "mcp_servers", "skills", "model_registry"]) {
    S.throwOn.add(t);
  }
  const mod = await load();
  const snap = await mod.enumeratePalette();
  assert.deepEqual(snap.assistants, []);
  assert.deepEqual(snap.agents, []);
  assert.deepEqual(snap.tools, []);
  assert.deepEqual(snap.mcps, []);
  assert.deepEqual(snap.skills, []);
  assert.deepEqual(snap.models, []);
  // Static catalog is unaffected by DB failures.
  assert.equal(snap.static_nodes.length, 10);
  assert.equal(snap.counts.static_nodes, 10);
});

// ════════════════════════════════════════════════════════════════════════════
// formatPaletteForPrompt (pure)
// ════════════════════════════════════════════════════════════════════════════

function emptySnapshot(): PaletteSnapshot {
  return {
    static_nodes: [
      { type: "trigger", label: "Manual Start", description: "entry" },
      { type: "io", subtype: "webhook", label: "Webhook", description: "inbound" },
    ],
    assistants: [],
    agents: [],
    tools: [],
    mcps: [],
    skills: [],
    models: [],
    counts: {},
  };
}

test("formatPaletteForPrompt - header + static nodes with/without subtype", async () => {
  reset();
  const mod = await load();
  const out = mod.formatPaletteForPrompt(emptySnapshot());

  assert.ok(out.startsWith("# WORKFLOW PALETTE"));
  assert.ok(out.includes("## Static node types (2)"));
  // No subtype → bare "trigger".
  assert.ok(out.includes("- trigger - Manual Start: entry"));
  // Subtype → "io:webhook".
  assert.ok(out.includes("- io:webhook - Webhook: inbound"));
  // Empty categories are omitted entirely.
  assert.equal(out.includes("## Assistants"), false);
  assert.equal(out.includes("## Agents"), false);
  assert.equal(out.includes("## AI Models"), false);
});

test("formatPaletteForPrompt - non-empty category section renders slug:name and description", async () => {
  reset();
  const mod = await load();
  const snap = emptySnapshot();
  snap.assistants = [
    { slug: "asst-1", name: "Helper", description: "useful helper" },
    { slug: "asst-2", name: "NoDesc", description: null },
  ];
  snap.tools = [{ slug: "calc", name: "Calculator" }];
  const out = mod.formatPaletteForPrompt(snap);

  assert.ok(out.includes("## Assistants (2)"));
  assert.ok(out.includes("- asst-1: Helper - useful helper"));
  // null description → no " - ..." suffix.
  assert.ok(out.includes("- asst-2: NoDesc"));
  assert.equal(out.includes("- asst-2: NoDesc - "), false);
  // undefined description (omitted property) → no suffix either.
  assert.ok(out.includes("## Tools (1)"));
  assert.ok(out.includes("- calc: Calculator"));
  assert.equal(out.includes("- calc: Calculator - "), false);
});

test("formatPaletteForPrompt - description truncated to 120 chars", async () => {
  reset();
  const mod = await load();
  const snap = emptySnapshot();
  const longDesc = "x".repeat(200);
  snap.agents = [{ slug: "a", name: "Agent", description: longDesc }];
  const out = mod.formatPaletteForPrompt(snap);

  const expected = `- a: Agent - ${"x".repeat(120)}`;
  assert.ok(out.includes(expected), "description sliced to first 120 chars");
  // The 121st 'x' must not appear contiguously past the slice.
  assert.equal(out.includes(`- a: Agent - ${"x".repeat(121)}`), false);
});

test("formatPaletteForPrompt - all five entity sections + models render when populated", async () => {
  reset();
  const mod = await load();
  const snap = emptySnapshot();
  snap.assistants = [{ slug: "as", name: "As" }];
  snap.agents = [{ slug: "ag", name: "Ag" }];
  snap.tools = [{ slug: "to", name: "To" }];
  snap.mcps = [{ slug: "mc", name: "Mc" }];
  snap.skills = [{ slug: "sk", name: "Sk" }];
  snap.models = [
    { slug: "gpt-9", provider: "openai", tier: "frontier" },
    { slug: "fast-1", provider: "groq", tier: "fast" },
  ];
  const out = mod.formatPaletteForPrompt(snap);

  assert.ok(out.includes("## Assistants (1)"));
  assert.ok(out.includes("## Agents (1)"));
  assert.ok(out.includes("## Tools (1)"));
  assert.ok(out.includes("## MCPs (1)"));
  assert.ok(out.includes("## Skills (1)"));
  assert.ok(out.includes("## AI Models (2)"));
  assert.ok(out.includes("- gpt-9 (openai / frontier)"));
  assert.ok(out.includes("- fast-1 (groq / fast)"));
});

test("formatPaletteForPrompt - round-trips a live enumeratePalette snapshot", async () => {
  reset();
  S.agents = [{ slug: "live-agent", name: "Live Agent", description: "real" }];
  S.models = [{ name: "live-model", provider: "anthropic", tier: "balanced" }];
  const mod = await load();
  const snap = await mod.enumeratePalette();
  const out = mod.formatPaletteForPrompt(snap);

  assert.ok(out.includes("## Agents (1)"));
  assert.ok(out.includes("- live-agent: Live Agent - real"));
  assert.ok(out.includes("## AI Models (1)"));
  assert.ok(out.includes("- live-model (anthropic / balanced)"));
  // The real STATIC_NODES catalog (10 entries) flows through.
  assert.ok(out.includes("## Static node types (10)"));
});
