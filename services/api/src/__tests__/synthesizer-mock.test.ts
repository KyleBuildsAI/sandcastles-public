/**
 * Library tests for services/api/src/lib/synthesizer/mock.ts.
 *
 * Not a route - there is no Express router. The harness mocks the single I/O
 * dependency (db.js's `query`, used only for slug resolution) BEFORE a
 * cache-busting dynamic import (mirrors the `?t=` technique from
 * wallets-routes.test.ts's startApp), then calls the one exported function
 * `mockExecuteWorkflow` directly and asserts its returned MockResult plus the
 * SQL the slug-resolution path issued.
 *
 * The graph-validation logic (trigger/output presence, Kahn's-algorithm cycle
 * detection, inbound/outbound connectivity, condition/loop checks) is all pure
 * and stays REAL for free coverage - it is driven through crafted node/edge
 * inputs. The only mocked surface is db.js.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── db.js - SQL-matching fake driven by mutable shared state ─────────────────

interface SqlCall {
  sql: string;
  params: unknown[];
}

interface DbState {
  /** Every (table, idCol, value) that should resolve to a live, enabled row. */
  liveSlugs: Set<string>;
  /** When set, the slug-resolution query throws this error once it is hit. */
  throwForSlug: string | null;
  sqlCalls: SqlCall[];
}

const db: DbState = {
  liveSlugs: new Set<string>(),
  throwForSlug: null,
  sqlCalls: [],
};

function reset(): void {
  db.liveSlugs = new Set<string>();
  db.throwForSlug = null;
  db.sqlCalls = [];
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

/** Key the fake "DB" on table + matched value. */
function liveKey(table: string, value: string): string {
  return `${table}::${value}`;
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      db.sqlCalls.push({ sql, params });
      const s = norm(sql);

      // The module only ever issues: SELECT id FROM <table> WHERE <col> = $1 [AND enabled = true] LIMIT 1
      const m = s.match(/^SELECT id FROM (\w+) WHERE/);
      if (m) {
        const table = m[1];
        const value = params[0] as string;
        if (db.throwForSlug !== null && value === db.throwForSlug) {
          throw new Error(`slug-resolution boom for ${value}`);
        }
        if (db.liveSlugs.has(liveKey(table, value))) {
          return { rows: [{ id: `id-${value}` }] };
        }
        return { rows: [] };
      }
      return { rows: [] };
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type MockModule = typeof import("../lib/synthesizer/mock.js");
async function load(): Promise<MockModule> {
  return import(`../lib/synthesizer/mock.js?t=${Date.now()}-${Math.random()}`) as Promise<MockModule>;
}

// ─── Node/edge builders ───────────────────────────────────────────────────────

interface TestNode {
  id: string;
  type: string;
  data?: Record<string, unknown>;
}
interface TestEdge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string | null;
}

let edgeSeq = 0;
function node(id: string, type: string, data?: Record<string, unknown>): TestNode {
  return data === undefined ? { id, type } : { id, type, data };
}
function edge(source: string, target: string, sourceHandle?: string | null): TestEdge {
  edgeSeq += 1;
  return sourceHandle === undefined
    ? { id: `e${edgeSeq}`, source, target }
    : { id: `e${edgeSeq}`, source, target, sourceHandle };
}

/** Mark a (table, value) pair as a live, enabled row. */
function makeLive(table: string, value: string): void {
  db.liveSlugs.add(liveKey(table, value));
}

const hasError = (r: MockModule extends never ? never : Awaited<ReturnType<MockModule["mockExecuteWorkflow"]>>, frag: string): boolean =>
  r.errors.some((e) => e.message.includes(frag));
const hasWarning = (r: Awaited<ReturnType<MockModule["mockExecuteWorkflow"]>>, frag: string): boolean =>
  r.warnings.some((w) => w.message.includes(frag));

// ════════════════════════════════════════════════════════════════════════════
// 1 + 2: trigger + output presence
// ════════════════════════════════════════════════════════════════════════════

test("happy path - single trigger + output, fully connected, passes clean", async () => {
  reset();
  const mod = await load();
  const nodes = [node("t", "trigger"), node("o", "output")];
  const edges = [edge("t", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.equal(r.passed, true);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(r.unresolved_slugs, []);
});

test("no trigger node → error 'no entry point'", async () => {
  reset();
  const mod = await load();
  // Single non-trigger output node with no edges. Output is an exit so no
  // outbound warning; it has no inbound but is also not an entry → inbound err.
  const nodes = [node("o", "output")];
  const r = await mod.mockExecuteWorkflow(nodes, []);
  assert.equal(r.passed, false);
  assert.ok(hasError(r, "No trigger node"));
});

test("more than one trigger → warning (only one fires)", async () => {
  reset();
  const mod = await load();
  const nodes = [node("t1", "trigger"), node("t2", "trigger"), node("o", "output")];
  const edges = [edge("t1", "o"), edge("t2", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.ok(hasWarning(r, "2 trigger nodes"));
  // Two triggers is a warning only, not an error.
  assert.equal(r.errors.length, 0);
});

test("no output node → warning 'No output node'; workflowOutput counts as output", async () => {
  reset();
  const mod = await load();
  // (a) no output at all → warning
  const a = await mod.mockExecuteWorkflow([node("t", "trigger")], []);
  assert.ok(hasWarning(a, "No output node"));

  // (b) workflowOutput type satisfies the output requirement (no such warning)
  const nodes = [node("t", "trigger"), node("o", "workflowOutput")];
  const edges = [edge("t", "o")];
  const b = await mod.mockExecuteWorkflow(nodes, edges);
  assert.equal(hasWarning(b, "No output node"), false);
  assert.equal(b.passed, true);
});

// ════════════════════════════════════════════════════════════════════════════
// 3: cycle detection (Kahn's)
// ════════════════════════════════════════════════════════════════════════════

test("cycle detected → error; edges referencing unknown nodes are ignored", async () => {
  reset();
  const mod = await load();
  // a → b → a forms a cycle; include a trigger so we isolate the cycle error.
  const nodes = [node("t", "trigger"), node("o", "output"), node("a", "step"), node("b", "step")];
  const edges = [
    edge("t", "a"),
    edge("a", "b"),
    edge("b", "a"), // back-edge → cycle
    edge("b", "o"),
    edge("ghost", "a"), // unknown source → skipped by the !inDeg.has guard
    edge("a", "ghost2"), // unknown target → skipped
  ];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.ok(hasError(r, "Cycle detected"));
  assert.equal(r.passed, false);
});

test("no cycle in a longer DAG → no cycle error", async () => {
  reset();
  const mod = await load();
  const nodes = [node("t", "trigger"), node("m", "step"), node("o", "output")];
  const edges = [edge("t", "m"), edge("m", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.equal(hasError(r, "Cycle detected"), false);
});

// ════════════════════════════════════════════════════════════════════════════
// 4 + 5: connectivity
// ════════════════════════════════════════════════════════════════════════════

test("non-entry node with no inbound edge → error 'no inbound edge'", async () => {
  reset();
  const mod = await load();
  // 'orphan' is a plain step with no inbound → error. It does have an outbound
  // to o so no outbound warning for it.
  const nodes = [node("t", "trigger"), node("orphan", "step"), node("o", "output")];
  const edges = [edge("t", "o"), edge("orphan", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.ok(hasError(r, "orphan: no inbound edge"));
});

test("non-exit node with no outbound edge → warning 'output goes nowhere'", async () => {
  reset();
  const mod = await load();
  // 'dead' has an inbound from t but no outbound and is not an exit → warning.
  const nodes = [node("t", "trigger"), node("dead", "step"), node("o", "output")];
  const edges = [edge("t", "dead"), edge("t", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.ok(hasWarning(r, "dead: no outbound edge"));
});

test("io webhook subtype is treated as an entry (no inbound-edge error)", async () => {
  reset();
  const mod = await load();
  // io+webhook is an entry, so no inbound edge is required. It still needs an
  // outbound or it would warn - give it one to keep this assertion focused.
  const nodes = [
    node("wh", "io", { subtype: "webhook" }),
    node("o", "output"),
  ];
  const edges = [edge("wh", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.equal(hasError(r, "wh: no inbound edge"), false);
  // Note: there is no trigger node here, so a trigger error is expected.
  assert.ok(hasError(r, "No trigger node"));
});

test("io node WITHOUT webhook subtype is NOT an entry → needs an inbound edge", async () => {
  reset();
  const mod = await load();
  const nodes = [
    node("t", "trigger"),
    node("plainio", "io", { subtype: "other" }),
    node("o", "output"),
  ];
  const edges = [edge("t", "o"), edge("plainio", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.ok(hasError(r, "plainio: no inbound edge"));
});

// ════════════════════════════════════════════════════════════════════════════
// 6: slug resolution (the hottest synthesizer failure)
// ════════════════════════════════════════════════════════════════════════════

test("entity node resolves to a live row → no slug error, correct table + slug column", async () => {
  reset();
  makeLive("assistants", "helper-bot");
  const mod = await load();
  const nodes = [
    node("t", "trigger"),
    node("a", "assistant", { entitySlug: "helper-bot" }),
    node("o", "output"),
  ];
  const edges = [edge("t", "a"), edge("a", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.equal(r.passed, true);
  assert.deepEqual(r.unresolved_slugs, []);
  // Verify the query used the `slug` column and the assistants table with the enabled filter.
  const call = db.sqlCalls.find((c) => norm(c.sql).startsWith("SELECT id FROM assistants"));
  assert.ok(call, "assistants query issued");
  assert.ok(norm(call!.sql).includes("WHERE slug = $1"));
  assert.ok(norm(call!.sql).includes("AND enabled = true"));
  assert.deepEqual(call!.params, ["helper-bot"]);
});

test("tool / mcp / model nodes resolve on the `name` column (not slug)", async () => {
  reset();
  makeLive("tools", "bash");
  makeLive("mcp_servers", "filesystem");
  makeLive("model_registry", "claude-opus");
  const mod = await load();
  const nodes = [
    node("t", "trigger"),
    node("tl", "tool", { entitySlug: "bash" }),
    node("mc", "mcp", { entitySlug: "filesystem" }),
    node("md", "model", { entitySlug: "claude-opus" }),
    node("o", "output"),
  ];
  const edges = [edge("t", "tl"), edge("tl", "mc"), edge("mc", "md"), edge("md", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.deepEqual(r.unresolved_slugs, []);
  for (const tbl of ["tools", "mcp_servers", "model_registry"]) {
    const call = db.sqlCalls.find((c) => norm(c.sql).startsWith(`SELECT id FROM ${tbl}`));
    assert.ok(call, `${tbl} query issued`);
    assert.ok(norm(call!.sql).includes("WHERE name = $1"), `${tbl} keyed on name`);
  }
});

test("entity node missing entitySlug → error, no DB query issued", async () => {
  reset();
  const mod = await load();
  const nodes = [
    node("t", "trigger"),
    node("a", "agent", {}), // no entitySlug
    node("o", "output"),
  ];
  const edges = [edge("t", "a"), edge("a", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.ok(hasError(r, "missing entitySlug"));
  // It `continue`s before any query.
  assert.equal(db.sqlCalls.some((c) => norm(c.sql).startsWith("SELECT id FROM agents")), false);
  // No unresolved_slug recorded for the missing-slug case.
  assert.deepEqual(r.unresolved_slugs, []);
});

test("entity node with unknown slug → error + unresolved_slugs entry", async () => {
  reset();
  // skills table has nothing live → "ghost-skill" won't resolve.
  const mod = await load();
  const nodes = [
    node("t", "trigger"),
    node("s", "skill", { entitySlug: "ghost-skill" }),
    node("o", "output"),
  ];
  const edges = [edge("t", "s"), edge("s", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.ok(hasError(r, 'slug "ghost-skill" not found in skills'));
  assert.deepEqual(r.unresolved_slugs, [{ kind: "skill", slug: "ghost-skill", node_id: "s" }]);
  // skills use the `slug` column.
  const call = db.sqlCalls.find((c) => norm(c.sql).startsWith("SELECT id FROM skills"));
  assert.ok(norm(call!.sql).includes("WHERE slug = $1"));
});

test("slug-resolution query throwing → error, NOT pushed to unresolved_slugs", async () => {
  reset();
  db.throwForSlug = "explodes";
  const mod = await load();
  const nodes = [
    node("t", "trigger"),
    node("a", "agent", { entitySlug: "explodes" }),
    node("o", "output"),
  ];
  const edges = [edge("t", "a"), edge("a", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.ok(hasError(r, "slug-resolution error"));
  assert.ok(hasError(r, "slug-resolution boom for explodes"));
  // The catch branch records an error but does NOT add to unresolved_slugs.
  assert.deepEqual(r.unresolved_slugs, []);
});

test("non-entity node types are never slug-checked (no query)", async () => {
  reset();
  const mod = await load();
  const nodes = [node("t", "trigger"), node("x", "transform", { entitySlug: "ignored" }), node("o", "output")];
  const edges = [edge("t", "x"), edge("x", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  // "transform" is not in ENTITY_BY_TYPE → loop `continue`s, no query.
  assert.equal(db.sqlCalls.length, 0);
  assert.equal(r.passed, true);
});

// ════════════════════════════════════════════════════════════════════════════
// 7: condition node both-branches; loop node max_iterations
// ════════════════════════════════════════════════════════════════════════════

test("condition node with both true + false branches → no condition error", async () => {
  reset();
  const mod = await load();
  const nodes = [
    node("t", "trigger"),
    node("c", "logic", { subtype: "condition" }),
    node("yes", "output"),
    node("no", "output"),
  ];
  const edges = [
    edge("t", "c"),
    edge("c", "yes", "true"),
    edge("c", "no", "false"),
  ];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.equal(hasError(r, "TRUE-branch"), false);
  assert.equal(hasError(r, "FALSE-branch"), false);
  assert.equal(r.passed, true);
});

test("condition node missing TRUE branch → error; missing FALSE branch → error", async () => {
  reset();
  const mod = await load();
  // Only the false branch is connected → TRUE-branch error.
  const nodesT = [node("t", "trigger"), node("c", "logic", { subtype: "condition" }), node("no", "output")];
  const edgesT = [edge("t", "c"), edge("c", "no", "false")];
  const rT = await mod.mockExecuteWorkflow(nodesT, edgesT);
  assert.ok(hasError(rT, "missing TRUE-branch edge"));
  assert.equal(hasError(rT, "missing FALSE-branch edge"), false);

  reset();
  // Only the true branch is connected → FALSE-branch error.
  const nodesF = [node("t", "trigger"), node("c", "logic", { subtype: "condition" }), node("yes", "output")];
  const edgesF = [edge("t", "c"), edge("c", "yes", "true")];
  const rF = await mod.mockExecuteWorkflow(nodesF, edgesF);
  assert.ok(hasError(rF, "missing FALSE-branch edge"));
  assert.equal(hasError(rF, "missing TRUE-branch edge"), false);
});

test("loop node with a positive max_iterations cap → no loop error", async () => {
  reset();
  const mod = await load();
  const nodes = [
    node("t", "trigger"),
    node("lp", "logic", { subtype: "loop", max_iterations: 5 }),
    node("o", "output"),
  ];
  const edges = [edge("t", "lp"), edge("lp", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.equal(hasError(r, "positive max_iterations"), false);
  assert.equal(r.passed, true);
});

test("loop node with missing/zero cap → error 'positive max_iterations'", async () => {
  reset();
  const mod = await load();
  // (a) missing cap (NaN) → error
  const nodesMissing = [node("t", "trigger"), node("lp", "logic", { subtype: "loop" }), node("o", "output")];
  const a = await mod.mockExecuteWorkflow(nodesMissing, [edge("t", "lp"), edge("lp", "o")]);
  assert.ok(hasError(a, "lp: loop node needs a positive max_iterations cap"));

  reset();
  // (b) zero cap → error
  const nodesZero = [node("t", "trigger"), node("lp", "logic", { subtype: "loop", max_iterations: 0 }), node("o", "output")];
  const b = await mod.mockExecuteWorkflow(nodesZero, [edge("t", "lp"), edge("lp", "o")]);
  assert.ok(hasError(b, "positive max_iterations"));

  reset();
  // (c) negative cap → error
  const nodesNeg = [node("t", "trigger"), node("lp", "logic", { subtype: "loop", max_iterations: -3 }), node("o", "output")];
  const c = await mod.mockExecuteWorkflow(nodesNeg, [edge("t", "lp"), edge("lp", "o")]);
  assert.ok(hasError(c, "positive max_iterations"));
});

test("logic node with neither condition nor loop subtype → no branch/cap errors", async () => {
  reset();
  const mod = await load();
  const nodes = [node("t", "trigger"), node("g", "logic", { subtype: "merge" }), node("o", "output")];
  const edges = [edge("t", "g"), edge("g", "o")];
  const r = await mod.mockExecuteWorkflow(nodes, edges);
  assert.equal(hasError(r, "TRUE-branch"), false);
  assert.equal(hasError(r, "max_iterations"), false);
  assert.equal(r.passed, true);
});

// ════════════════════════════════════════════════════════════════════════════
// Combined: passed is false whenever any error exists; warnings don't fail it
// ════════════════════════════════════════════════════════════════════════════

test("warnings alone keep passed=true; any error flips passed=false", async () => {
  reset();
  const mod = await load();
  // Warning-only graph: a single trigger with no output → only a warning.
  const warnOnly = await mod.mockExecuteWorkflow([node("t", "trigger")], []);
  assert.equal(warnOnly.errors.length, 0);
  assert.ok(warnOnly.warnings.length >= 1);
  assert.equal(warnOnly.passed, true);

  reset();
  // Error graph: missing trigger.
  const errGraph = await mod.mockExecuteWorkflow([node("o", "output")], []);
  assert.ok(errGraph.errors.length >= 1);
  assert.equal(errGraph.passed, false);
});

test("empty graph - no nodes, no edges → no trigger error, warning for no output", async () => {
  reset();
  const mod = await load();
  const r = await mod.mockExecuteWorkflow([], []);
  // visited (0) < nodes.length (0) is false → no cycle error on empty graph.
  assert.equal(hasError(r, "Cycle detected"), false);
  assert.ok(hasError(r, "No trigger node"));
  assert.ok(hasWarning(r, "No output node"));
});
