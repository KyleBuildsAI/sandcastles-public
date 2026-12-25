/**
 * Library tests for services/api/src/lib/memory/fact-extractor.ts.
 *
 * Not a route - there is no Express router. The single export is the async
 * `extractFacts`; `insertFact` is a private helper reached only through it.
 * The harness mocks every I/O dependency BEFORE a cache-busting dynamic
 * import (mirrors the `?t=` technique from wallets-routes.test.ts's startApp),
 * then calls extractFacts with crafted inputs and asserts the SQL the module
 * issues (via the db fake) + the logEvent side-effects + the swallow/return
 * behavior of every branch.
 *
 * MOCKED (all I/O):
 *   ../llm.js                       chatCompletion → returns a canned LLMResponse
 *   ../db.js                        query → SQL-matching fake that records calls
 *   ../embeddings.js                generateEmbeddingDetailed → vector|null|throw
 *   ../observability/logger.js      logEvent → records calls
 *   ../security/memory-scanner.js   scanMemoryContent → drives allow/reject;
 *                                   toLogPayload kept as a thin passthrough
 *
 * fact-extractor.ts has NO module-load-time side effects, NO external npm
 * package import, and NO global fetch use - so nothing extra to stub.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Shared mutable state driven by the mocks ─────────────────────────────────

interface SqlCall {
  sql: string;
  params: unknown[];
}

interface LogCall {
  level: string;
  component: string;
  message: string;
  metadata?: Record<string, unknown>;
}

interface FactInput {
  subject: string;
  predicate: string;
  object: string;
  confidence: number;
  supersedes?: boolean;
}

interface RelInput {
  from_fact_index: number;
  relationship: string;
  to_fact_index: number;
  confidence?: number;
}

interface State {
  // chatCompletion control
  llmContent: string;
  llmThrows: boolean;
  llmCalls: Array<{ messages: unknown; options: unknown }>;
  // db.query control
  sqlCalls: SqlCall[];
  // SELECT id FROM facts (supersede lookup) → rows returned
  existingFactIds: string[];
  // sequential ids handed out by INSERT INTO facts ... RETURNING id
  insertIdQueue: string[];
  insertCounter: number;
  dbThrowOn: string | null; // substring of a normalized SQL that should throw
  // embeddings control
  embeddingResult: { vector: number[]; model: string } | null;
  embeddingThrows: boolean;
  embeddingCalls: Array<{ text: string; opts: unknown }>;
  // scanner control
  scanVerdict: "allow" | "reject";
  scanFindingsCount: number; // >0 with allow → warn-tier log path
  scanCalls: Array<{ content: string; writer: string }>;
  // logger
  logEvents: LogCall[];
}

const S: State = {
  llmContent: "",
  llmThrows: false,
  llmCalls: [],
  sqlCalls: [],
  existingFactIds: [],
  insertIdQueue: [],
  insertCounter: 0,
  dbThrowOn: null,
  embeddingResult: null,
  embeddingThrows: false,
  embeddingCalls: [],
  scanVerdict: "allow",
  scanFindingsCount: 0,
  scanCalls: [],
  logEvents: [],
};

function reset(): void {
  S.llmContent = "";
  S.llmThrows = false;
  S.llmCalls = [];
  S.sqlCalls = [];
  S.existingFactIds = [];
  S.insertIdQueue = [];
  S.insertCounter = 0;
  S.dbThrowOn = null;
  S.embeddingResult = null;
  S.embeddingThrows = false;
  S.embeddingCalls = [];
  S.scanVerdict = "allow";
  S.scanFindingsCount = 0;
  S.scanCalls = [];
  S.logEvents = [];
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// A canned LLMResponse - only `.content` is read by fact-extractor.
function llmResponse(content: string): Record<string, unknown> {
  return {
    content,
    model: "test-model",
    input_tokens: 1,
    output_tokens: 1,
    cost_usd: 0,
    routing_reason: "direct",
    fallback_used: false,
    tool_call_count: 0,
  };
}

// ─── ../llm.js ────────────────────────────────────────────────────────────────

mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (messages: unknown, _model: unknown, options: unknown) => {
      S.llmCalls.push({ messages, options });
      if (S.llmThrows) throw new Error("llm boom");
      return llmResponse(S.llmContent);
    },
  },
});

// ─── ../db.js - SQL-matching fake ─────────────────────────────────────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      if (S.dbThrowOn !== null && s.includes(S.dbThrowOn)) {
        throw new Error(`db boom: ${S.dbThrowOn}`);
      }

      // supersede lookup
      if (s.startsWith("SELECT id FROM facts WHERE subject = $1 AND predicate = $2")) {
        return { rows: S.existingFactIds.map((id) => ({ id })) };
      }
      // valid_to update on superseded rows
      if (s.startsWith("UPDATE facts SET valid_to = NOW()")) {
        return { rows: [] };
      }
      // insertFact main upsert (RETURNING id)
      if (s.startsWith("INSERT INTO facts (")) {
        const id = S.insertIdQueue[S.insertCounter] ?? `fact-${S.insertCounter + 1}`;
        S.insertCounter += 1;
        return { rows: [{ id }] };
      }
      // relationship insert
      if (s.startsWith("INSERT INTO fact_relationships")) {
        return { rows: [] };
      }
      return { rows: [] };
    },
  },
});

// ─── ../embeddings.js ─────────────────────────────────────────────────────────

mock.module("../lib/embeddings.js", {
  namedExports: {
    generateEmbeddingDetailed: async (text: string, opts: unknown) => {
      S.embeddingCalls.push({ text, opts });
      if (S.embeddingThrows) throw new Error("embed boom");
      return S.embeddingResult;
    },
  },
});

// ─── ../observability/logger.js ───────────────────────────────────────────────

mock.module("../lib/observability/logger.js", {
  namedExports: {
    logEvent: (level: string, component: string, message: string, options?: { metadata?: Record<string, unknown> }): Promise<void> => {
      S.logEvents.push({ level, component, message, metadata: options?.metadata });
      return Promise.resolve();
    },
  },
});

// ─── ../security/memory-scanner.js ────────────────────────────────────────────
// scanMemoryContent drives insertFact's reject/warn branches. toLogPayload is
// a thin shape used only for the metadata payload.

mock.module("../lib/security/memory-scanner.js", {
  namedExports: {
    scanMemoryContent: (content: string, ctx: { writer: string }) => {
      S.scanCalls.push({ content, writer: ctx.writer });
      const findings = Array.from({ length: S.scanFindingsCount }, (_v, i) => ({
        category: "destructive_command",
        severity: "warn",
        rule_id: `rule.${i}`,
        match_excerpt: "x",
        redacted_preview: "y",
      }));
      if (S.scanVerdict === "reject") {
        return { verdict: "reject", findings, guidance: "g" };
      }
      return { verdict: "allow", findings };
    },
    toLogPayload: (_verdict: unknown, writer: string, tier: string) => ({
      event: "memory_scan",
      writer,
      tier,
    }),
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type FactExtractorModule = typeof import("../lib/memory/fact-extractor.js");
async function load(): Promise<FactExtractorModule> {
  return import(`../lib/memory/fact-extractor.js?t=${Date.now()}-${Math.random()}`) as Promise<FactExtractorModule>;
}

// Build the JSON the LLM "returns". fact-extractor strips ``` fences then
// JSON.parses it.
function llmJson(facts: FactInput[], relationships?: RelInput[]): string {
  const payload: Record<string, unknown> = { facts };
  if (relationships !== undefined) payload.relationships = relationships;
  return JSON.stringify(payload);
}

const fact = (over: Partial<FactInput> = {}): FactInput => ({
  subject: "user",
  predicate: "lives in",
  object: "LA",
  confidence: 0.9,
  ...over,
});

const insertCalls = (): SqlCall[] => S.sqlCalls.filter((c) => norm(c.sql).startsWith("INSERT INTO facts ("));
const relCalls = (): SqlCall[] => S.sqlCalls.filter((c) => norm(c.sql).startsWith("INSERT INTO fact_relationships"));
const supersedeUpdates = (): SqlCall[] => S.sqlCalls.filter((c) => norm(c.sql).startsWith("UPDATE facts SET valid_to = NOW()"));

// ════════════════════════════════════════════════════════════════════════════
// extractFacts - kill-switch
// ════════════════════════════════════════════════════════════════════════════

test("extractFacts - FACT_EXTRACTION_ENABLED=false short-circuits before any I/O", async () => {
  reset();
  const prev = process.env.FACT_EXTRACTION_ENABLED;
  process.env.FACT_EXTRACTION_ENABLED = "false";
  try {
    const mod = await load();
    await mod.extractFacts("in", "out", null, null);
    assert.equal(S.llmCalls.length, 0, "no LLM call");
    assert.equal(S.sqlCalls.length, 0, "no db call");
  } finally {
    if (prev === undefined) delete process.env.FACT_EXTRACTION_ENABLED;
    else process.env.FACT_EXTRACTION_ENABLED = prev;
  }
});

// ════════════════════════════════════════════════════════════════════════════
// extractFacts - happy path (single fact, embeddings present)
// ════════════════════════════════════════════════════════════════════════════

test("extractFacts - stages one high-confidence fact with an embedding vector", async () => {
  reset();
  S.llmContent = llmJson([fact({ confidence: 0.95 })]);
  S.embeddingResult = { vector: [0.1, 0.2, 0.3], model: "emb-model" };
  const mod = await load();

  await mod.extractFacts("I live in LA", "Noted.", "task-1", "conv-1", "proj-1");

  // chatCompletion got the routing context + privacy options.
  assert.equal(S.llmCalls.length, 1);
  const opts = S.llmCalls[0].options as { maxTokens: number; temperature: number; routingContext: { context: string } };
  assert.equal(opts.maxTokens, 1024);
  assert.equal(opts.temperature, 0.1);
  assert.equal(opts.routingContext.context, "fact-extraction");

  // one INSERT INTO facts with the expected params.
  const ins = insertCalls();
  assert.equal(ins.length, 1);
  const p = ins[0].params;
  assert.equal(p[0], "user");        // subject
  assert.equal(p[1], "lives in");    // predicate
  assert.equal(p[2], "LA");          // object
  assert.equal(p[3], 0.95);          // confidence
  assert.equal(p[4], "task-1");      // source_task_id
  assert.equal(p[5], "conv-1");      // source_conversation_id
  assert.equal(p[6], "proj-1");      // project_id
  assert.equal(p[7], "[0.1,0.2,0.3]"); // embedding vector string
  assert.equal(p[9], "cloud");       // privacy_tier (no privacy opt → cloud)
  assert.equal(p[10], "emb-model");  // embedding_model

  // "Facts extracted: 1" info log emitted.
  assert.ok(S.logEvents.some((e) => e.level === "info" && /Facts extracted: 1/.test(e.message)));
});

test("extractFacts - null embedding → vector + model stored as null", async () => {
  reset();
  S.llmContent = llmJson([fact()]);
  S.embeddingResult = null;
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);

  const p = insertCalls()[0].params;
  assert.equal(p[7], null); // vectorStr null
  assert.equal(p[10], null); // embeddingModel null
});

test("extractFacts - privacy:required → local tier + privacy forwarded to embeddings", async () => {
  reset();
  S.llmContent = llmJson([fact()]);
  S.embeddingResult = { vector: [1], model: "m" };
  const mod = await load();

  await mod.extractFacts("in", "out", null, null, null, { privacy: "required" });

  const p = insertCalls()[0].params;
  assert.equal(p[9], "local"); // privacy_tier
  // generateEmbeddingDetailed received the opts (privacy=required).
  const eopts = S.embeddingCalls[0].opts as { privacy: string };
  assert.equal(eopts.privacy, "required");
  // chatCompletion routingContext.privacy forwarded too.
  const copts = S.llmCalls[0].options as { privacy: string };
  assert.equal(copts.privacy, "required");
});

// ════════════════════════════════════════════════════════════════════════════
// extractFacts - JSON cleaning + parse failure
// ════════════════════════════════════════════════════════════════════════════

test("extractFacts - strips ```json fences before parsing", async () => {
  reset();
  S.llmContent = "```json\n" + llmJson([fact()]) + "\n```";
  S.embeddingResult = null;
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);
  assert.equal(insertCalls().length, 1, "fenced JSON parsed and one fact inserted");
});

test("extractFacts - unparseable LLM output is swallowed (returns, no inserts)", async () => {
  reset();
  S.llmContent = "this is not json at all {";
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);
  assert.equal(insertCalls().length, 0);
  // No error log - parse failure is the non-critical early return.
  assert.equal(S.logEvents.some((e) => e.level === "error"), false);
});

test("extractFacts - facts not an array → early return", async () => {
  reset();
  S.llmContent = JSON.stringify({ facts: { not: "array" } });
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);
  assert.equal(insertCalls().length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// extractFacts - per-fact filtering branches
// ════════════════════════════════════════════════════════════════════════════

test("extractFacts - fact missing required field is skipped (continue branch)", async () => {
  reset();
  S.llmContent = llmJson([
    fact({ subject: "" }),                 // empty subject → skip
    { subject: "user", predicate: "", object: "x", confidence: 0.9 }, // empty predicate → skip
    { subject: "user", predicate: "p", object: "", confidence: 0.9 }, // empty object → skip
    fact({ confidence: 0.99 }),            // valid
  ]);
  S.embeddingResult = null;
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);
  assert.equal(insertCalls().length, 1, "only the complete fact inserts");
});

test("extractFacts - confidence below 0.7 is skipped (placeholder push, no insert)", async () => {
  reset();
  S.llmContent = llmJson([fact({ confidence: 0.5 })]);
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);
  assert.equal(insertCalls().length, 0, "low-confidence fact not persisted");
  // extractedCount = 0 → no "Facts extracted" log.
  assert.equal(S.logEvents.some((e) => /Facts extracted/.test(e.message)), false);
});

// ════════════════════════════════════════════════════════════════════════════
// extractFacts - scanner reject / warn (via insertFact)
// ════════════════════════════════════════════════════════════════════════════

test("extractFacts - scanner reject skips persistence + logs memory_scan_rejected", async () => {
  reset();
  S.llmContent = llmJson([fact()]);
  S.scanVerdict = "reject";
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);
  assert.equal(insertCalls().length, 0, "reject → no INSERT");
  assert.equal(S.embeddingCalls.length, 0, "reject short-circuits before embedding");
  assert.ok(S.logEvents.some((e) => e.level === "warn" && e.message === "memory_scan_rejected"));
});

test("extractFacts - scanner allow-with-findings logs memory_scan_warning then persists", async () => {
  reset();
  S.llmContent = llmJson([fact()]);
  S.scanVerdict = "allow";
  S.scanFindingsCount = 2;
  S.embeddingResult = null;
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);
  assert.ok(S.logEvents.some((e) => e.level === "info" && e.message === "memory_scan_warning"));
  assert.equal(insertCalls().length, 1, "warn-tier still persists");
});

// ════════════════════════════════════════════════════════════════════════════
// extractFacts - supersede branch
// ════════════════════════════════════════════════════════════════════════════

test("extractFacts - supersedes: closes existing rows + warn log", async () => {
  reset();
  S.llmContent = llmJson([fact({ supersedes: true, confidence: 0.95 })]);
  S.existingFactIds = ["old-1", "old-2"];
  S.insertIdQueue = ["new-1"];
  S.embeddingResult = null;
  const mod = await load();

  await mod.extractFacts("in", "out", "task-9", null);

  // SELECT lookup happened with subject+predicate.
  const sel = S.sqlCalls.find((c) => norm(c.sql).startsWith("SELECT id FROM facts WHERE subject = $1"));
  assert.ok(sel);
  assert.deepEqual(sel!.params, ["user", "lives in"]);

  // new fact inserted, both old rows closed via UPDATE ... valid_to.
  assert.equal(insertCalls().length, 1);
  const ups = supersedeUpdates();
  assert.equal(ups.length, 2);
  assert.deepEqual(ups.map((u) => u.params[0]), ["new-1", "new-1"]); // superseded_by = new id
  assert.deepEqual(ups.map((u) => u.params[1]).sort(), ["old-1", "old-2"]);

  assert.ok(S.logEvents.some((e) => e.level === "warn" && /Fact superseded/.test(e.message)));
});

test("extractFacts - supersedes but no prior rows → no UPDATE, no superseded warn", async () => {
  reset();
  S.llmContent = llmJson([fact({ supersedes: true, confidence: 0.95 })]);
  S.existingFactIds = [];
  S.insertIdQueue = ["new-1"];
  S.embeddingResult = null;
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);
  assert.equal(supersedeUpdates().length, 0);
  assert.equal(S.logEvents.some((e) => /Fact superseded/.test(e.message)), false);
  assert.equal(insertCalls().length, 1);
});

test("extractFacts - supersedes but scanner rejects the new fact → no UPDATE of old rows", async () => {
  reset();
  // supersede path, but the insert returns null (scanner reject) → the
  // `if (newFactId)` guard skips closing the old rows.
  S.llmContent = llmJson([fact({ supersedes: true, confidence: 0.95 })]);
  S.existingFactIds = ["old-1"];
  S.scanVerdict = "reject";
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);
  assert.equal(insertCalls().length, 0, "rejected fact not inserted");
  assert.equal(supersedeUpdates().length, 0, "old rows untouched when new insert rejected");
});

// ════════════════════════════════════════════════════════════════════════════
// extractFacts - relationships
// ════════════════════════════════════════════════════════════════════════════

test("extractFacts - relationships between two inserted facts are persisted", async () => {
  reset();
  S.llmContent = llmJson(
    [fact({ subject: "a", confidence: 0.9 }), fact({ subject: "b", confidence: 0.9 })],
    [{ from_fact_index: 0, relationship: "used_for", to_fact_index: 1, confidence: 0.8 }],
  );
  S.insertIdQueue = ["id-0", "id-1"];
  S.embeddingResult = null;
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);

  const rels = relCalls();
  assert.equal(rels.length, 1);
  assert.deepEqual(rels[0].params, ["id-0", "used_for", "id-1", 0.8]);
});

test("extractFacts - relationship default confidence 0.8 when omitted", async () => {
  reset();
  S.llmContent = llmJson(
    [fact({ subject: "a", confidence: 0.9 }), fact({ subject: "b", confidence: 0.9 })],
    [{ from_fact_index: 0, relationship: "related_to", to_fact_index: 1 }],
  );
  S.insertIdQueue = ["id-0", "id-1"];
  S.embeddingResult = null;
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);
  assert.equal(relCalls()[0].params[3], 0.8);
});

test("extractFacts - relationship referencing a skipped (low-conf) fact is dropped", async () => {
  reset();
  // index 0 is low-confidence → insertedIds[0] === "" → relationship skipped.
  S.llmContent = llmJson(
    [fact({ subject: "a", confidence: 0.5 }), fact({ subject: "b", confidence: 0.9 })],
    [{ from_fact_index: 0, relationship: "used_for", to_fact_index: 1, confidence: 0.7 }],
  );
  S.insertIdQueue = ["id-1"]; // only the valid fact gets an id
  S.embeddingResult = null;
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);
  assert.equal(relCalls().length, 0, "relationship with an empty fromId dropped");
});

test("extractFacts - relationship missing relationship-type is dropped", async () => {
  reset();
  S.llmContent = llmJson(
    [fact({ subject: "a", confidence: 0.9 }), fact({ subject: "b", confidence: 0.9 })],
    [{ from_fact_index: 0, relationship: "", to_fact_index: 1, confidence: 0.7 }],
  );
  S.insertIdQueue = ["id-0", "id-1"];
  S.embeddingResult = null;
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);
  assert.equal(relCalls().length, 0);
});

test("extractFacts - relationships not an array → relationship loop skipped, facts still inserted", async () => {
  reset();
  // relationships present but not an array.
  S.llmContent = JSON.stringify({ facts: [fact()], relationships: "nope" });
  S.embeddingResult = null;
  const mod = await load();

  await mod.extractFacts("in", "out", null, null);
  assert.equal(insertCalls().length, 1);
  assert.equal(relCalls().length, 0);
});

// ════════════════════════════════════════════════════════════════════════════
// extractFacts - outer error swallow
// ════════════════════════════════════════════════════════════════════════════

test("extractFacts - chatCompletion throwing is caught + error logged to console", async () => {
  reset();
  S.llmThrows = true;
  const mod = await load();

  const errs: string[] = [];
  const orig = console.error;
  console.error = (msg?: unknown) => { errs.push(String(msg)); };
  try {
    await mod.extractFacts("in", "out", null, null); // must not throw
  } finally {
    console.error = orig;
  }
  assert.equal(insertCalls().length, 0);
  assert.ok(errs.some((e) => /Fact extraction failed/.test(e)), "console.error carried the failure");
});

test("extractFacts - a db error mid-loop is caught by the outer try (no throw to caller)", async () => {
  reset();
  S.llmContent = llmJson([fact({ confidence: 0.9 })]);
  S.embeddingResult = null;
  S.dbThrowOn = "INSERT INTO facts (";
  const mod = await load();

  const orig = console.error;
  const errs: string[] = [];
  console.error = (msg?: unknown) => { errs.push(String(msg)); };
  try {
    await mod.extractFacts("in", "out", null, null); // must not throw
  } finally {
    console.error = orig;
  }
  assert.ok(errs.some((e) => /Fact extraction failed/.test(e)));
});
