/**
 * Library tests for services/api/src/lib/autoskill/detector.ts.
 *
 * Not a route - there is no Express router. The sole export is
 * `detectPattern(taskId)`. Every I/O dependency is mocked BEFORE a
 * cache-busting dynamic import (the `?t=` template-literal technique from
 * wallets-routes.test.ts's startApp / skills-lib.test.ts's load), which is
 * critical because ../queue.js builds a `new Queue` at module-load time -
 * mocking ../queue.js avoids the bullmq/ioredis side-effect entirely.
 *
 * MOCKED (all I/O): ../db.js (SQL-matching fake), ../llm.js (chatCompletion),
 * ../queue.js (taskQueue.add), ../observability/logger.js (logEvent capture).
 *
 * Each test drives the mutable shared state `S`, calls detectPattern, then
 * asserts the issued SQL, the LLM call args, the enqueue side-effect, and the
 * captured log events. Branches covered: task-missing early return, no-embedding
 * early return, below-threshold early return, existing-pattern update, new-pattern
 * create (with description success + description-throw swallow), enqueue success +
 * enqueue rejection swallow, and the outer catch (error log).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ─── Mutable shared state driven by the mocks ─────────────────────────────────

interface TaskRow {
  embedding: string | null;
  input_message: string;
}
interface SimilarRow {
  id: string;
  similarity: number;
  input_message: string;
}
interface ExistingPatternRow {
  id: string;
  task_ids: string[];
}
interface LogEntry {
  level: string;
  component: string;
  message: string;
  metadata?: Record<string, unknown>;
}
interface State {
  sqlCalls: Array<{ sql: string; params: unknown[] }>;
  // Result for the "load task" SELECT (rows[0] used when present).
  taskRows: TaskRow[];
  // Result for the "find similar tasks" SELECT.
  similarRows: SimilarRow[];
  // Result for the "existing pattern" SELECT.
  existingPatternRows: ExistingPatternRow[];
  // id RETURNING-ed by the INSERT INTO prompt_patterns.
  insertedPatternId: string;
  // when set, query() throws for the matching SQL fragment (drives outer catch).
  throwOnSqlFragment: string | null;
  // chatCompletion behaviour
  chatContent: string;
  chatThrows: boolean;
  chatCalls: Array<{ messages: unknown; second: unknown; opts: unknown }>;
  // taskQueue.add behaviour
  enqueueCalls: Array<{ name: string; data: unknown }>;
  enqueueRejects: boolean;
  logEvents: LogEntry[];
}

const S: State = {
  sqlCalls: [],
  taskRows: [],
  similarRows: [],
  existingPatternRows: [],
  insertedPatternId: "pattern-1234-5678",
  throwOnSqlFragment: null,
  chatContent: "These tasks all rename batches of files.",
  chatThrows: false,
  chatCalls: [],
  enqueueCalls: [],
  enqueueRejects: false,
  logEvents: [],
};

function reset(): void {
  S.sqlCalls = [];
  S.taskRows = [];
  S.similarRows = [];
  S.existingPatternRows = [];
  S.insertedPatternId = "pattern-1234-5678";
  S.throwOnSqlFragment = null;
  S.chatContent = "These tasks all rename batches of files.";
  S.chatThrows = false;
  S.chatCalls = [];
  S.enqueueCalls = [];
  S.enqueueRejects = false;
  S.logEvents = [];
}

const norm = (sql: string): string => sql.replace(/\s+/g, " ").trim();

// ─── db.js - SQL-matching fake ────────────────────────────────────────────────

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      S.sqlCalls.push({ sql, params });
      const s = norm(sql);

      if (S.throwOnSqlFragment !== null && s.includes(S.throwOnSqlFragment)) {
        throw new Error("db boom");
      }

      // 1. load task embedding
      if (s.startsWith("SELECT embedding, input_message FROM tasks")) {
        return { rows: S.taskRows };
      }
      // 2. find similar tasks (vector distance)
      if (s.includes("AS similarity")) {
        return { rows: S.similarRows };
      }
      // 4. existing pattern lookup (array overlap)
      if (s.includes("SELECT id, task_ids FROM prompt_patterns")) {
        return { rows: S.existingPatternRows };
      }
      // update-existing-pattern path
      if (s.startsWith("UPDATE prompt_patterns SET task_ids")) {
        return { rows: [] };
      }
      // 5. create new pattern
      if (s.startsWith("INSERT INTO prompt_patterns")) {
        return { rows: [{ id: S.insertedPatternId }] };
      }
      // 6. update description
      if (s.startsWith("UPDATE prompt_patterns SET pattern_description")) {
        return { rows: [] };
      }
      return { rows: [] };
    },
  },
});

// ─── llm.js ───────────────────────────────────────────────────────────────────

mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (messages: unknown, second: unknown, opts: unknown) => {
      S.chatCalls.push({ messages, second, opts });
      if (S.chatThrows) throw new Error("llm boom");
      return {
        content: S.chatContent,
        model: "haiku",
        input_tokens: 1,
        output_tokens: 1,
        cost_usd: 0,
        routing_reason: "fast",
        fallback_used: false,
        tool_call_count: 0,
      };
    },
  },
});

// ─── queue.js - taskQueue fake (avoids real bullmq Queue at module load) ──────

mock.module("../lib/queue.js", {
  namedExports: {
    connection: { host: "localhost", port: 6379 },
    taskQueue: {
      add: async (name: string, data: unknown) => {
        S.enqueueCalls.push({ name, data });
        if (S.enqueueRejects) throw new Error("enqueue boom");
        return { id: "job-1" };
      },
    },
    kairosQueue: { add: async () => ({ id: "job-k" }) },
    createWorker: () => ({}),
    createKairosWorker: () => ({}),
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
    ) => {
      S.logEvents.push({ level, component, message, metadata: options?.metadata });
    },
  },
});

// ─── Cache-busting dynamic import (fresh module instance per test) ────────────

type DetectorModule = typeof import("../lib/autoskill/detector.js");
async function load(): Promise<DetectorModule> {
  return import(`../lib/autoskill/detector.js?t=${Date.now()}-${Math.random()}`) as Promise<DetectorModule>;
}

const TASK_ID = "task-aaaa";

function similar(over: Partial<SimilarRow> = {}): SimilarRow {
  return { id: "task-bbbb", similarity: 0.95, input_message: "rename my photos", ...over };
}

// ─── early returns ────────────────────────────────────────────────────────────

test("detectPattern - task not found (no rows) returns early, no further SQL", async () => {
  reset();
  S.taskRows = [];
  const mod = await load();
  await mod.detectPattern(TASK_ID);
  // only the task-load SELECT ran
  assert.equal(S.sqlCalls.length, 1);
  assert.ok(norm(S.sqlCalls[0].sql).startsWith("SELECT embedding, input_message FROM tasks"));
  assert.deepEqual(S.sqlCalls[0].params, [TASK_ID]);
  assert.equal(S.logEvents.length, 0);
});

test("detectPattern - task with null embedding returns early", async () => {
  reset();
  S.taskRows = [{ embedding: null, input_message: "hello" }];
  const mod = await load();
  await mod.detectPattern(TASK_ID);
  // no similarity query was issued
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).includes("AS similarity")), false);
  assert.equal(S.enqueueCalls.length, 0);
});

test("detectPattern - no similar matches above threshold returns early", async () => {
  reset();
  S.taskRows = [{ embedding: "[0.1,0.2]", input_message: "hello" }];
  // below SIMILARITY_THRESHOLD (0.85)
  S.similarRows = [similar({ id: "x", similarity: 0.5 })];
  const mod = await load();
  await mod.detectPattern(TASK_ID);
  // similarity query ran, but no pattern lookup/insert
  assert.ok(S.sqlCalls.some((c) => norm(c.sql).includes("AS similarity")));
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).includes("SELECT id, task_ids FROM prompt_patterns")), false);
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("INSERT INTO prompt_patterns")), false);
  assert.equal(S.enqueueCalls.length, 0);
});

// ─── existing-pattern update path ─────────────────────────────────────────────

test("detectPattern - existing pattern is updated (merged ids), logged, returns without insert/enqueue", async () => {
  reset();
  S.taskRows = [{ embedding: "[0.1]", input_message: "rename photos" }];
  S.similarRows = [similar({ id: "task-bbbb", similarity: 0.9 })];
  S.existingPatternRows = [{ id: "pat-existing-0000", task_ids: ["task-cccc"] }];
  const mod = await load();
  await mod.detectPattern(TASK_ID);

  const upd = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE prompt_patterns SET task_ids"));
  assert.ok(upd, "existing pattern updated");
  // merged ids: existing + [taskId, matchId] deduped
  const mergedIds = upd!.params[0] as string[];
  assert.deepEqual([...mergedIds].sort(), ["task-aaaa", "task-bbbb", "task-cccc"].sort());
  assert.equal(upd!.params[1], 3); // task_count
  assert.equal(upd!.params[2], "pat-existing-0000"); // WHERE id

  // no new pattern created, nothing enqueued
  assert.equal(S.sqlCalls.some((c) => norm(c.sql).startsWith("INSERT INTO prompt_patterns")), false);
  assert.equal(S.enqueueCalls.length, 0);

  // logged the update
  const logged = S.logEvents.find((e) => e.message.startsWith("Pattern updated"));
  assert.ok(logged);
  assert.equal(logged!.level, "info");
  assert.equal(logged!.component, "worker");
  assert.equal(logged!.metadata?.pattern_id, "pat-existing-0000");
  assert.equal(logged!.metadata?.task_count, 3);
});

test("detectPattern - existing pattern merge dedups overlapping ids (no duplicates)", async () => {
  reset();
  S.taskRows = [{ embedding: "[0.1]", input_message: "rename photos" }];
  S.similarRows = [similar({ id: "task-bbbb", similarity: 0.9 })];
  // existing already contains both the current task and the match
  S.existingPatternRows = [{ id: "pat-existing-0001", task_ids: ["task-aaaa", "task-bbbb"] }];
  const mod = await load();
  await mod.detectPattern(TASK_ID);
  const upd = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE prompt_patterns SET task_ids"));
  const mergedIds = upd!.params[0] as string[];
  assert.equal(mergedIds.length, 2);
  assert.equal(upd!.params[1], 2);
});

// ─── new-pattern create path (description success) ────────────────────────────

test("detectPattern - new pattern: insert, describe via Haiku, update description, log, enqueue", async () => {
  reset();
  S.taskRows = [{ embedding: "[0.42]", input_message: "rename my photos batch" }];
  S.similarRows = [
    similar({ id: "task-bbbb", similarity: 0.95, input_message: "rename my videos batch" }),
    similar({ id: "task-cccc", similarity: 0.88, input_message: "rename my docs batch" }),
  ];
  S.existingPatternRows = [];
  S.chatContent = "  All tasks rename batches of files.  ";
  const mod = await load();
  await mod.detectPattern(TASK_ID);
  // allow the fire-and-forget taskQueue.add().catch() to settle
  await new Promise((r) => setImmediate(r));

  // INSERT INTO prompt_patterns with [taskId, ...matchIds] and count
  const ins = S.sqlCalls.find((c) => norm(c.sql).startsWith("INSERT INTO prompt_patterns"));
  assert.ok(ins);
  assert.deepEqual(ins!.params[0], ["task-aaaa", "task-bbbb", "task-cccc"]);
  assert.equal(ins!.params[1], 3);

  // chatCompletion invoked once with the fast routing context + maxTokens 128
  assert.equal(S.chatCalls.length, 1);
  const opts = S.chatCalls[0].opts as {
    routingContext: { assistantTier: string; context: string };
    maxTokens: number;
    temperature: number;
  };
  assert.equal(opts.routingContext.assistantTier, "fast");
  assert.equal(opts.routingContext.context, "pattern-description");
  assert.equal(opts.maxTokens, 128);
  assert.equal(opts.temperature, 0.2);
  // the user prompt enumerates all three task inputs
  const messages = S.chatCalls[0].messages as Array<{ role: string; content: string }>;
  assert.equal(messages[0].role, "system");
  assert.match(messages[1].content, /rename my photos batch/);
  assert.match(messages[1].content, /rename my videos batch/);
  assert.match(messages[1].content, /rename my docs batch/);

  // description UPDATE used the trimmed content + inserted pattern id
  const descUpd = S.sqlCalls.find((c) => norm(c.sql).startsWith("UPDATE prompt_patterns SET pattern_description"));
  assert.ok(descUpd);
  assert.deepEqual(descUpd!.params, ["All tasks rename batches of files.", "pattern-1234-5678"]);

  // logged the detection
  const logged = S.logEvents.find((e) => e.message.startsWith("New pattern detected"));
  assert.ok(logged);
  assert.equal(logged!.metadata?.pattern_id, "pattern-1234-5678");
  assert.equal(logged!.metadata?.task_count, 3);

  // enqueued skill generation with the pattern id
  assert.equal(S.enqueueCalls.length, 1);
  assert.equal(S.enqueueCalls[0].name, "generate-skill");
  assert.deepEqual(S.enqueueCalls[0].data, { patternId: "pattern-1234-5678" });
});

test("detectPattern - new pattern truncates each task input to 200 chars in the prompt", async () => {
  reset();
  const long = "x".repeat(300);
  S.taskRows = [{ embedding: "[0.1]", input_message: long }];
  S.similarRows = [similar({ id: "task-bbbb", similarity: 0.9, input_message: long })];
  S.existingPatternRows = [];
  const mod = await load();
  await mod.detectPattern(TASK_ID);
  await new Promise((r) => setImmediate(r));
  const messages = S.chatCalls[0].messages as Array<{ role: string; content: string }>;
  // 200 x's appear, but never 201 in a row
  assert.match(messages[1].content, /x{200}/);
  assert.equal(/x{201}/.test(messages[1].content), false);
});

// ─── description-generation throw is swallowed ────────────────────────────────

test("detectPattern - description generation throw is swallowed; pattern still logged + enqueued", async () => {
  reset();
  S.taskRows = [{ embedding: "[0.1]", input_message: "rename photos" }];
  S.similarRows = [similar({ id: "task-bbbb", similarity: 0.9 })];
  S.existingPatternRows = [];
  S.chatThrows = true;
  const mod = await load();
  await mod.detectPattern(TASK_ID); // must not throw
  await new Promise((r) => setImmediate(r));

  // no description UPDATE issued
  assert.equal(
    S.sqlCalls.some((c) => norm(c.sql).startsWith("UPDATE prompt_patterns SET pattern_description")),
    false,
  );
  // detection still logged
  assert.ok(S.logEvents.some((e) => e.message.startsWith("New pattern detected")));
  // skill generation still enqueued
  assert.equal(S.enqueueCalls.length, 1);
  assert.equal(S.enqueueCalls[0].name, "generate-skill");
  // no error-level event from the outer catch
  assert.equal(S.logEvents.some((e) => e.level === "error"), false);
});

// ─── enqueue rejection is swallowed ───────────────────────────────────────────

test("detectPattern - taskQueue.add rejection is swallowed (.catch), no error log", async () => {
  reset();
  S.taskRows = [{ embedding: "[0.1]", input_message: "rename photos" }];
  S.similarRows = [similar({ id: "task-bbbb", similarity: 0.9 })];
  S.existingPatternRows = [];
  S.enqueueRejects = true;
  const mod = await load();
  await mod.detectPattern(TASK_ID); // must not throw
  await new Promise((r) => setImmediate(r));
  assert.equal(S.enqueueCalls.length, 1);
  assert.ok(S.logEvents.some((e) => e.message.startsWith("New pattern detected")));
  assert.equal(S.logEvents.some((e) => e.level === "error"), false);
});

// ─── outer catch (error log) ──────────────────────────────────────────────────

test("detectPattern - db error in the outer try is caught and logged at error level", async () => {
  reset();
  S.taskRows = [{ embedding: "[0.1]", input_message: "rename photos" }];
  S.similarRows = [similar({ id: "task-bbbb", similarity: 0.9 })];
  S.existingPatternRows = [];
  // make the INSERT throw so the outer catch fires
  S.throwOnSqlFragment = "INSERT INTO prompt_patterns";
  const mod = await load();
  await mod.detectPattern(TASK_ID); // must not throw

  const err = S.logEvents.find((e) => e.level === "error");
  assert.ok(err, "error event logged");
  assert.equal(err!.component, "worker");
  assert.match(err!.message, /Pattern detection failed: db boom/);
  assert.equal(err!.metadata, undefined);
  // never reached the enqueue step
  assert.equal(S.enqueueCalls.length, 0);
});

test("detectPattern - error from the task-load query is also caught", async () => {
  reset();
  S.throwOnSqlFragment = "SELECT embedding, input_message FROM tasks";
  const mod = await load();
  await mod.detectPattern(TASK_ID); // must not throw
  assert.ok(S.logEvents.some((e) => e.level === "error" && /Pattern detection failed/.test(e.message)));
});
