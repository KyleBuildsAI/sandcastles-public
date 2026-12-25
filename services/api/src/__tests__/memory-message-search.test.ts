/**
 * Library tests for services/api/src/lib/memory/message-search.ts (P6-3b
 * semantic message-history search).
 *
 * Not a route - there is no Express router. The harness mocks every I/O
 * dependency BEFORE a cache-busting dynamic import (mirrors the `?t=`
 * technique from wallets-routes.test.ts's startApp and the lib-test
 * loadModule idiom in openrouter-refresh.test.ts / skills-lib.test.ts),
 * then calls each exported function directly and asserts return shapes +
 * mocked side-effects.
 *
 * MOCKED I/O: db.js (query), embeddings.js (generateEmbeddingDetailed),
 *             observability/logger.js (logEvent). The module under test has
 *             NO module-load-time side effects (no new Queue/Client) and uses
 *             no global fetch of its own - its only network I/O is inside
 *             generateEmbeddingDetailed, which we mock wholesale.
 *
 * REAL (kept for free coverage): queryColumn (pure SQL-string builder driven
 *   through searchMessageHistory) and formatMessageHitsForPrompt (pure).
 *
 * Exercised exports:
 *   searchMessageHistory     - empty/whitespace/non-string guard; dual-embed
 *                              success (both columns); partial failure (one
 *                              space throws → logged → partial result); wrong
 *                              dimension → that space dropped; every
 *                              queryColumn WHERE branch (conversationId,
 *                              custom/empty excludeRoles, excludeMessageId,
 *                              privacy required vs preferred); default + custom
 *                              limit.
 *   formatMessageHitsForPrompt - empty → ""; dedupe-by-id keeping min distance;
 *                              distance sort; content truncation; Date vs
 *                              string created_at; MAX_TOTAL_HITS slice.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the mocks ─────────────────────────────────

interface DbCall {
  sql: string;
  params: unknown[];
}

interface EmbedConfig {
  /** Vector to return for this override, or null to simulate "returned null". */
  vector: number[] | null;
  /** When true, generateEmbeddingDetailed throws for this override. */
  throws: boolean;
  /** Optional non-Error rejection value (exercises the String(err) branch). */
  throwValue?: unknown;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  role: string;
  content: string;
  created_at: Date;
  distance: number;
}

interface LogCall {
  level: string;
  component: string;
  message: string;
  options?: { metadata?: Record<string, unknown> };
}

interface State {
  sqlCalls: DbCall[];
  /** Rows returned for an "embedding" (cloud) column SELECT. */
  cloudRows: MessageRow[];
  /** Rows returned for an "embedding_local" column SELECT. */
  localRows: MessageRow[];
  /** Per-override embed behavior. */
  embed: { local: EmbedConfig; cloud: EmbedConfig };
  logCalls: LogCall[];
}

const S: State = {
  sqlCalls: [],
  cloudRows: [],
  localRows: [],
  embed: {
    local: { vector: null, throws: false },
    cloud: { vector: null, throws: false },
  },
  logCalls: [],
};

function reset(): void {
  S.sqlCalls = [];
  S.cloudRows = [];
  S.localRows = [];
  S.embed = {
    local: { vector: null, throws: false },
    cloud: { vector: null, throws: false },
  };
  S.logCalls = [];
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

/** Build a vector of the given dimension (filled with the supplied value). */
function vec(dim: number, fill = 0.1): number[] {
  return new Array<number>(dim).fill(fill);
}

function row(over: Partial<MessageRow> = {}): MessageRow {
  return {
    id: "m-1",
    conversation_id: "c-1",
    role: "user",
    content: "hello world",
    created_at: new Date("2026-05-01T12:00:00Z"),
    distance: 0.2,
    ...over,
  };
}

// ─── db.js - SQL-matching fake ────────────────────────────────────────────────
// queryColumn issues exactly one SELECT per space; the column name in the
// projection/ORDER BY tells us which result set to return.

mock.module("../lib/db.js", {
  defaultExport: { end: async (): Promise<void> => {} },
  namedExports: {
    pool: { end: async (): Promise<void> => {} },
    query: async (sql: string, params: unknown[] = []): Promise<{ rows: MessageRow[] }> => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);
      // The local column SELECT references "embedding_local"; the cloud one
      // references bare "embedding". Check local FIRST (it contains the
      // substring "embedding").
      if (s.includes("embedding_local <=>")) {
        return { rows: S.localRows };
      }
      if (s.includes("embedding <=>")) {
        return { rows: S.cloudRows };
      }
      return { rows: [] };
    },
  },
});

// ─── embeddings.js ────────────────────────────────────────────────────────────
// Only generateEmbeddingDetailed is imported (EmbeddingResult is a type-only
// import, erased at compile time).

interface EmbeddingResultShape {
  vector: number[];
  model: string;
}

mock.module("../lib/embeddings.js", {
  namedExports: {
    generateEmbeddingDetailed: async (
      _text: string,
      opts?: { modelOverride?: "local" | "cloud" },
    ): Promise<EmbeddingResultShape | null> => {
      const override = opts?.modelOverride ?? "cloud";
      const cfg = S.embed[override];
      if (cfg.throws) {
        if ("throwValue" in cfg) throw cfg.throwValue;
        throw new Error(`embed boom for ${override}`);
      }
      return cfg.vector ? { vector: cfg.vector, model: `model-${override}` } : null;
    },
  },
});

// ─── observability/logger.js ──────────────────────────────────────────────────

mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (
      level: string,
      component: string,
      message: string,
      options?: { metadata?: Record<string, unknown> },
    ): Promise<void> => {
      S.logCalls.push({ level, component, message, options });
      return Promise.resolve();
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type SearchModule = typeof import("../lib/memory/message-search.js");
async function load(): Promise<SearchModule> {
  return import(`../lib/memory/message-search.js?t=${Date.now()}-${Math.random()}`) as Promise<SearchModule>;
}

// Convenience accessors for the captured SQL.
function cloudCall(): DbCall | undefined {
  return S.sqlCalls.find((c) => norm(c.sql).includes("embedding <=>") && !norm(c.sql).includes("embedding_local <=>"));
}
function localCall(): DbCall | undefined {
  return S.sqlCalls.find((c) => norm(c.sql).includes("embedding_local <=>"));
}

// ════════════════════════════════════════════════════════════════════════════
// searchMessageHistory - input guard
// ════════════════════════════════════════════════════════════════════════════

test("searchMessageHistory - empty string → EMPTY_RESULT, no embed/query", async () => {
  reset();
  const mod = await load();
  const out = await mod.searchMessageHistory("");
  assert.deepEqual(out, { cloud: [], local: [] });
  assert.equal(S.sqlCalls.length, 0);
});

test("searchMessageHistory - whitespace-only string → EMPTY_RESULT", async () => {
  reset();
  const mod = await load();
  const out = await mod.searchMessageHistory("   \n\t  ");
  assert.deepEqual(out, { cloud: [], local: [] });
  assert.equal(S.sqlCalls.length, 0);
});

test("searchMessageHistory - non-string query → EMPTY_RESULT", async () => {
  reset();
  const mod = await load();
  const out = await mod.searchMessageHistory(123 as unknown as string);
  assert.deepEqual(out, { cloud: [], local: [] });
  assert.equal(S.sqlCalls.length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// searchMessageHistory - dual-embed success (both spaces query their columns)
// ════════════════════════════════════════════════════════════════════════════

test("searchMessageHistory - both spaces embed → both columns queried; vector literals + default limit", async () => {
  reset();
  S.embed.cloud = { vector: vec(1536, 0.5), throws: false };
  S.embed.local = { vector: vec(768, 0.25), throws: false };
  S.cloudRows = [row({ id: "cloud-hit", distance: 0.1 })];
  S.localRows = [row({ id: "local-hit", distance: 0.3 })];

  const mod = await load();
  const out = await mod.searchMessageHistory("recall something");

  assert.equal(out.cloud.length, 1);
  assert.equal(out.cloud[0].id, "cloud-hit");
  assert.equal(out.local.length, 1);
  assert.equal(out.local[0].id, "local-hit");

  // Cloud column query: param $1 is the 1536-dim literal; default limit 5
  // is the LAST param (only param besides the vector, since no filters).
  const cc = cloudCall();
  assert.ok(cc, "cloud column queried");
  assert.equal(cc!.params[0], `[${vec(1536, 0.5).join(",")}]`);
  assert.equal(cc!.params[cc!.params.length - 1], 5, "default limit 5");

  const lc = localCall();
  assert.ok(lc, "local column queried");
  assert.equal(lc!.params[0], `[${vec(768, 0.25).join(",")}]`);
  assert.equal(lc!.params[lc!.params.length - 1], 5);

  // No partial-failure logging on the happy path.
  assert.equal(S.logCalls.length, 0);
});

test("searchMessageHistory - custom limit threads through to BOTH column queries", async () => {
  reset();
  S.embed.cloud = { vector: vec(1536), throws: false };
  S.embed.local = { vector: vec(768), throws: false };
  const mod = await load();
  await mod.searchMessageHistory("q", { limit: 11 });
  assert.equal(cloudCall()!.params[cloudCall()!.params.length - 1], 11);
  assert.equal(localCall()!.params[localCall()!.params.length - 1], 11);
});

// ════════════════════════════════════════════════════════════════════════════
// searchMessageHistory - partial failure & dimension gating
// ════════════════════════════════════════════════════════════════════════════

test("searchMessageHistory - local embed throws → cloud-only result; warn logged for local", async () => {
  reset();
  S.embed.cloud = { vector: vec(1536), throws: false };
  S.embed.local = { vector: null, throws: true };
  S.cloudRows = [row({ id: "cloud-only" })];

  const mod = await load();
  const out = await mod.searchMessageHistory("workstation down");

  assert.equal(out.cloud.length, 1);
  assert.equal(out.cloud[0].id, "cloud-only");
  assert.deepEqual(out.local, []);
  // Local column never queried.
  assert.equal(localCall(), undefined);
  // tryEmbedWithOverride logged a warn for the local override.
  const warn = S.logCalls.find((l) => l.level === "warn" && l.component === "message-search");
  assert.ok(warn, "warn logged for failed local embed");
  assert.equal(warn!.options?.metadata?.override, "local");
  assert.match(String(warn!.options?.metadata?.err), /embed boom for local/);
});

test("searchMessageHistory - cloud embed throws → local-only result; warn logged for cloud", async () => {
  reset();
  S.embed.cloud = { vector: null, throws: true };
  S.embed.local = { vector: vec(768), throws: false };
  S.localRows = [row({ id: "local-only" })];

  const mod = await load();
  const out = await mod.searchMessageHistory("q");

  assert.deepEqual(out.cloud, []);
  assert.equal(out.local.length, 1);
  assert.equal(cloudCall(), undefined);
  const warn = S.logCalls.find((l) => l.options?.metadata?.override === "cloud");
  assert.ok(warn);
});

test("searchMessageHistory - non-Error rejection → warn logs String(err) fallback", async () => {
  reset();
  // local rejects with a non-Error value → exercises the String(err) branch.
  S.embed.local = { vector: null, throws: true, throwValue: "string failure" };
  S.embed.cloud = { vector: vec(1536), throws: false };
  S.cloudRows = [row({ id: "c" })];
  const mod = await load();
  const out = await mod.searchMessageHistory("q");
  assert.equal(out.cloud.length, 1);
  assert.deepEqual(out.local, []);
  const warn = S.logCalls.find((l) => l.options?.metadata?.override === "local");
  assert.ok(warn);
  assert.equal(warn!.options?.metadata?.err, "string failure");
});

test("searchMessageHistory - both embeds throw → EMPTY result + two warns; no queries", async () => {
  reset();
  S.embed.cloud = { vector: null, throws: true };
  S.embed.local = { vector: null, throws: true };
  const mod = await load();
  const out = await mod.searchMessageHistory("q");
  assert.deepEqual(out, { cloud: [], local: [] });
  assert.equal(S.sqlCalls.length, 0, "no column queries when both embeds fail");
  assert.equal(S.logCalls.filter((l) => l.level === "warn").length, 2);
});

test("searchMessageHistory - embed returns null (disabled) → that space dropped, no warn", async () => {
  reset();
  // cloud disabled (returns null), local produces a good 768-dim vector.
  S.embed.cloud = { vector: null, throws: false };
  S.embed.local = { vector: vec(768), throws: false };
  S.localRows = [row({ id: "l" })];
  const mod = await load();
  const out = await mod.searchMessageHistory("q");
  assert.deepEqual(out.cloud, []);
  assert.equal(out.local.length, 1);
  assert.equal(cloudCall(), undefined);
  // null return is NOT an error → no warn logged.
  assert.equal(S.logCalls.length, 0);
});

test("searchMessageHistory - wrong cloud dimension (not 1536) is gated out", async () => {
  reset();
  S.embed.cloud = { vector: vec(768), throws: false }; // wrong dim for cloud column
  S.embed.local = { vector: vec(768), throws: false };
  S.localRows = [row({ id: "l" })];
  const mod = await load();
  const out = await mod.searchMessageHistory("q");
  assert.deepEqual(out.cloud, [], "1536 gate rejects 768-dim vector");
  assert.equal(out.local.length, 1);
  assert.equal(cloudCall(), undefined);
});

test("searchMessageHistory - wrong local dimension (not 768) is gated out", async () => {
  reset();
  S.embed.cloud = { vector: vec(1536), throws: false };
  S.embed.local = { vector: vec(1536), throws: false }; // wrong dim for local column
  S.cloudRows = [row({ id: "c" })];
  const mod = await load();
  const out = await mod.searchMessageHistory("q");
  assert.equal(out.cloud.length, 1);
  assert.deepEqual(out.local, [], "768 gate rejects 1536-dim vector");
  assert.equal(localCall(), undefined);
});

// ════════════════════════════════════════════════════════════════════════════
// queryColumn WHERE-clause branches (driven through searchMessageHistory)
// ════════════════════════════════════════════════════════════════════════════

test("queryColumn - default options: excludeRoles ['system'] + privacy filter, no convo/exclude-id", async () => {
  reset();
  S.embed.cloud = { vector: vec(1536), throws: false };
  const mod = await load();
  await mod.searchMessageHistory("q"); // local stays empty (no local vector)
  const cc = cloudCall();
  assert.ok(cc);
  const sql = norm(cc!.sql);
  assert.ok(sql.includes("embedding IS NOT NULL"));
  // default excludeRoles = ['system'] → role <> ALL($n::text[])
  assert.ok(sql.includes("role <> ALL($2::text[])"));
  assert.deepEqual(cc!.params[1], ["system"]);
  // privacy undefined → exclude local-tier filter present
  assert.ok(sql.includes("privacy_tier <> 'local'"));
  // no conversation_id / id <> branches
  assert.equal(sql.includes("conversation_id ="), false);
  assert.equal(sql.includes("id <> $"), false);
  // params: [vector, excludeRoles, limit]
  assert.equal(cc!.params.length, 3);
  assert.equal(cc!.params[2], 5);
});

test("queryColumn - conversationId, excludeMessageId, custom excludeRoles all wire params in order", async () => {
  reset();
  S.embed.cloud = { vector: vec(1536), throws: false };
  const mod = await load();
  await mod.searchMessageHistory("q", {
    conversationId: "conv-9",
    excludeRoles: ["assistant"],
    excludeMessageId: "msg-skip",
    limit: 3,
  });
  const cc = cloudCall();
  assert.ok(cc);
  const sql = norm(cc!.sql);
  assert.ok(sql.includes("conversation_id = $2"));
  assert.ok(sql.includes("role <> ALL($3::text[])"));
  assert.ok(sql.includes("id <> $4"));
  assert.ok(sql.includes("privacy_tier <> 'local'"));
  // params: [vector, conversationId, excludeRoles, excludeMessageId, limit]
  assert.deepEqual(cc!.params, [
    `[${vec(1536).join(",")}]`,
    "conv-9",
    ["assistant"],
    "msg-skip",
    3,
  ]);
});

test("queryColumn - empty excludeRoles array omits the role filter entirely", async () => {
  reset();
  S.embed.cloud = { vector: vec(1536), throws: false };
  const mod = await load();
  await mod.searchMessageHistory("q", { excludeRoles: [] });
  const cc = cloudCall();
  assert.ok(cc);
  const sql = norm(cc!.sql);
  assert.equal(sql.includes("role <> ALL"), false, "empty excludeRoles → no role filter");
  // params: [vector, limit] only (privacy filter is a SQL literal, not a param)
  assert.equal(cc!.params.length, 2);
  assert.equal(cc!.params[1], 5);
});

test("queryColumn - privacy 'required' DROPS the privacy_tier filter (private mode sees local)", async () => {
  reset();
  S.embed.cloud = { vector: vec(1536), throws: false };
  const mod = await load();
  await mod.searchMessageHistory("q", { privacy: "required" });
  const cc = cloudCall();
  assert.ok(cc);
  assert.equal(norm(cc!.sql).includes("privacy_tier <> 'local'"), false);
});

test("queryColumn - privacy 'preferred' KEEPS the privacy_tier filter", async () => {
  reset();
  S.embed.cloud = { vector: vec(1536), throws: false };
  const mod = await load();
  await mod.searchMessageHistory("q", { privacy: "preferred" });
  const cc = cloudCall();
  assert.ok(cc);
  assert.ok(norm(cc!.sql).includes("privacy_tier <> 'local'"));
});

test("queryColumn - local column uses 'embedding_local' projection + ORDER BY", async () => {
  reset();
  S.embed.local = { vector: vec(768), throws: false };
  S.localRows = [row({ id: "l" })];
  const mod = await load();
  await mod.searchMessageHistory("q");
  const lc = localCall();
  assert.ok(lc);
  const sql = norm(lc!.sql);
  assert.ok(sql.includes("embedding_local <=> $1::vector AS distance"));
  assert.ok(sql.includes("ORDER BY embedding_local <=> $1::vector"));
  assert.ok(sql.includes("FROM messages"));
});

// ════════════════════════════════════════════════════════════════════════════
// formatMessageHitsForPrompt - pure helper
// ════════════════════════════════════════════════════════════════════════════

test("formatMessageHitsForPrompt - both sets empty → empty string", async () => {
  reset();
  const mod = await load();
  assert.equal(mod.formatMessageHitsForPrompt({ cloud: [], local: [] }), "");
});

test("formatMessageHitsForPrompt - dedupes by id keeping the lower distance", async () => {
  reset();
  const mod = await load();
  const out = mod.formatMessageHitsForPrompt({
    cloud: [row({ id: "dup", content: "cloud copy", distance: 0.8 })],
    local: [row({ id: "dup", content: "local copy", distance: 0.2 })],
  });
  // appears once; the kept copy is the lower-distance (local) one.
  const occurrences = out.split("local copy").length - 1;
  assert.equal(occurrences, 1);
  assert.equal(out.includes("cloud copy"), false, "higher-distance dup dropped");
  assert.ok(out.startsWith("## Relevant Past Messages"));
});

test("formatMessageHitsForPrompt - sorts by distance ascending across spaces", async () => {
  reset();
  const mod = await load();
  const out = mod.formatMessageHitsForPrompt({
    cloud: [row({ id: "far", content: "FARTEXT", distance: 0.9 })],
    local: [row({ id: "near", content: "NEARTEXT", distance: 0.1 })],
  });
  assert.ok(out.indexOf("NEARTEXT") < out.indexOf("FARTEXT"), "nearest first");
});

test("formatMessageHitsForPrompt - truncates content over 200 chars with ellipsis + collapses whitespace", async () => {
  reset();
  const mod = await load();
  const long = "a ".repeat(300); // 600 chars, with internal whitespace
  const out = mod.formatMessageHitsForPrompt({
    cloud: [row({ id: "x", content: long })],
    local: [],
  });
  assert.ok(out.includes("…"), "ellipsis appended on truncation");
  // The rendered line collapses runs of whitespace to single spaces.
  const line = out.split("\n").find((l) => l.startsWith("- ["));
  assert.ok(line);
  assert.equal(/\s{2,}/.test(line!.replace(/^- \[[^\]]+\] /, "")), false, "internal whitespace collapsed");
});

test("formatMessageHitsForPrompt - Date created_at renders ISO yyyy-mm-dd; role is shown", async () => {
  reset();
  const mod = await load();
  const out = mod.formatMessageHitsForPrompt({
    cloud: [row({ id: "d", role: "assistant", content: "hi", created_at: new Date("2026-03-15T08:30:00Z") })],
    local: [],
  });
  assert.ok(out.includes("[2026-03-15 assistant]"));
});

test("formatMessageHitsForPrompt - non-Date created_at falls back to String().slice(0,10)", async () => {
  reset();
  const mod = await load();
  // pg can hand back a string when not parsed; the helper guards with instanceof.
  const hit = row({ id: "s", content: "yo" });
  (hit as unknown as Record<string, unknown>).created_at = "2026-07-04T00:00:00Z";
  const out = mod.formatMessageHitsForPrompt({ cloud: [hit], local: [] });
  assert.ok(out.includes("[2026-07-04 user]"));
});

test("formatMessageHitsForPrompt - caps at MAX_TOTAL_HITS (10) even with more hits", async () => {
  reset();
  const mod = await load();
  const many = Array.from({ length: 15 }, (_unused, i) =>
    row({ id: `h-${i}`, content: `C${i}`, distance: i / 100 }),
  );
  const out = mod.formatMessageHitsForPrompt({ cloud: many, local: [] });
  const lines = out.split("\n").filter((l) => l.startsWith("- ["));
  assert.equal(lines.length, 10, "sliced to MAX_TOTAL_HITS");
  // The 10 nearest (lowest distance: C0..C9) are kept; C10+ dropped.
  assert.ok(out.includes("] C0"));
  assert.ok(out.includes("] C9"));
  assert.equal(out.includes("] C10"), false);
});
