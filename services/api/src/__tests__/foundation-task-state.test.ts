/**
 * Testing foundation - DAG task-state transitions.
 *
 * Covers the two pure decision points of the orchestrated-task state
 * machine in lib/executor.ts:
 *   - checkTaskComplete: when a task counts as terminal, and when it
 *     counts as fully successful (drives the completed vs failed split)
 *   - assembleResult: sink-subtask detection (outputs nobody depends on
 *     become the user-facing result), result joining, the tasks row
 *     transition to 'completed', embedding write, and the follow-up
 *     jobs (extract-facts, detect-pattern) it enqueues
 *
 * Mocks db/queue/websocket/messages/embeddings/logger; no Postgres, no
 * Redis, no network. The full lifecycle against real Postgres lives in
 * integration-task-lifecycle.test.ts.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

interface CompletedSubtaskRow {
  key: string;
  output: string;
  depends_on: string[];
  assistant_id: string | null;
}

const dbState = {
  counts: { total: "0", terminal: "0", completed: "0" },
  completedSubtasks: [] as CompletedSubtaskRow[],
  inputMessage: "original request",
  conversationId: null as string | null,
  taskUpdates: [] as Array<{ sql: string; params: unknown[] }>,
  embeddingUpdates: [] as Array<{ params: unknown[] }>,
};

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("COUNT(*) FILTER")) {
        return { rows: [dbState.counts] };
      }
      if (sql.includes("FROM subtasks") && sql.includes("status = 'completed'")) {
        return { rows: dbState.completedSubtasks };
      }
      if (sql.startsWith("UPDATE tasks SET result")) {
        dbState.taskUpdates.push({ sql, params: params ?? [] });
        return { rows: [] };
      }
      if (sql.includes("UPDATE tasks SET") && sql.includes("embedding")) {
        dbState.embeddingUpdates.push({ params: params ?? [] });
        return { rows: [] };
      }
      if (sql.includes("SELECT input_message FROM tasks")) {
        return { rows: [{ input_message: dbState.inputMessage }] };
      }
      if (sql.includes("SELECT DISTINCT conversation_id FROM messages")) {
        return { rows: dbState.conversationId ? [{ conversation_id: dbState.conversationId }] : [] };
      }
      return { rows: [] };
    },
  },
});

const queuedJobs: Array<{ name: string; data: Record<string, unknown> }> = [];
mock.module("../lib/queue.js", {
  namedExports: {
    taskQueue: {
      add: async (name: string, data: Record<string, unknown>) => {
        queuedJobs.push({ name, data });
      },
    },
    syncRepeatableCron: async () => undefined,
    createWorker: () => ({ close: async () => undefined }),
    kairosQueue: { add: async () => undefined },
    createKairosWorker: () => ({ close: async () => undefined }),
    connection: {},
  },
});

const wsEvents: Array<{ type: string; task_id: string; data: Record<string, unknown> }> = [];
mock.module("../lib/websocket.js", {
  namedExports: {
    broadcastEvent: (e: { type: string; task_id: string; data: Record<string, unknown> }) => {
      wsEvents.push(e);
    },
  },
});

mock.module("../lib/push.js", {
  namedExports: { sendPushNotification: async () => undefined },
});

const insertedMessages: Array<Record<string, unknown>> = [];
mock.module("../lib/messages.js", {
  namedExports: {
    insertMessage: async (row: Record<string, unknown>) => {
      insertedMessages.push(row);
      return { id: "msg-1" };
    },
  },
});

const embeddingCalls: Array<{ text: string; opts: Record<string, unknown> | undefined }> = [];
mock.module("../lib/embeddings.js", {
  namedExports: {
    isEmbeddingEnabled: () => false,
    generateEmbedding: async (text: string, opts?: Record<string, unknown>) => {
      embeddingCalls.push({ text, opts });
      return [0.25, 0.5];
    },
    generateEmbeddingDetailed: async () => ({ vector: null, model: null }),
    searchSimilar: async () => [],
  },
});

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: async () => undefined },
});

mock.module("../lib/tools/registry.js", {
  namedExports: {
    getToolDefinitions: async () => [],
    executeTool: async () => ({ success: true, result: "", duration_ms: 0 }),
  },
});

const { checkTaskComplete, assembleResult } = await import("../lib/executor.js");

function resetState(): void {
  dbState.counts = { total: "0", terminal: "0", completed: "0" };
  dbState.completedSubtasks = [];
  dbState.conversationId = null;
  dbState.taskUpdates = [];
  dbState.embeddingUpdates = [];
  queuedJobs.length = 0;
  wsEvents.length = 0;
  insertedMessages.length = 0;
  embeddingCalls.length = 0;
}

// ── checkTaskComplete ──────────────────────────────────────────────────────

test("checkTaskComplete: all subtasks completed means complete and succeeded", async () => {
  resetState();
  dbState.counts = { total: "3", terminal: "3", completed: "3" };
  assert.deepEqual(await checkTaskComplete("t1"), { complete: true, allSucceeded: true });
});

test("checkTaskComplete: a failed or cancelled subtask still terminates the task, but not as a success", async () => {
  resetState();
  dbState.counts = { total: "3", terminal: "3", completed: "2" };
  assert.deepEqual(await checkTaskComplete("t1"), { complete: true, allSucceeded: false });
});

test("checkTaskComplete: in-flight subtasks keep the task open", async () => {
  resetState();
  dbState.counts = { total: "3", terminal: "2", completed: "2" };
  assert.deepEqual(await checkTaskComplete("t1"), { complete: false, allSucceeded: false });
});

test("checkTaskComplete: a task with zero subtasks is neither complete nor succeeded", async () => {
  resetState();
  dbState.counts = { total: "0", terminal: "0", completed: "0" };
  assert.deepEqual(await checkTaskComplete("t1"), { complete: false, allSucceeded: false });
});

// ── assembleResult ─────────────────────────────────────────────────────────

test("assembleResult: the single sink's output becomes the task result and the task completes", async () => {
  resetState();
  dbState.completedSubtasks = [
    { key: "research", output: "raw notes", depends_on: [], assistant_id: "a-1" },
    { key: "write", output: "Final report text", depends_on: ["research"], assistant_id: "a-2" },
  ];
  await assembleResult("t1");

  assert.equal(dbState.taskUpdates.length, 1);
  const [result, taskId] = dbState.taskUpdates[0].params;
  assert.equal(result, "Final report text");
  assert.equal(taskId, "t1");
  assert.ok(dbState.taskUpdates[0].sql.includes("status = 'completed'"));

  const complete = wsEvents.find((e) => e.type === "task_complete");
  assert.ok(complete, "task_complete WS event fires");
});

test("assembleResult: multiple sinks are joined with a separator", async () => {
  resetState();
  dbState.completedSubtasks = [
    { key: "a", output: "part one", depends_on: [], assistant_id: null },
    { key: "b", output: "part two", depends_on: [], assistant_id: null },
  ];
  await assembleResult("t1");
  const [result] = dbState.taskUpdates[0].params;
  assert.equal(result, "part one\n\n---\n\npart two");
});

test("assembleResult: no completed subtasks yields the explicit no-output result", async () => {
  resetState();
  dbState.completedSubtasks = [];
  await assembleResult("t1");
  const [result] = dbState.taskUpdates[0].params;
  assert.equal(result, "No output produced.");
});

test("assembleResult: enqueues extract-facts and detect-pattern follow-ups", async () => {
  resetState();
  dbState.completedSubtasks = [
    { key: "only", output: "done", depends_on: [], assistant_id: null },
  ];
  await assembleResult("t1");
  const names = queuedJobs.map((j) => j.name);
  assert.ok(names.includes("extract-facts"), "extract-facts queued");
  assert.ok(names.includes("detect-pattern"), "detect-pattern queued");
  const extract = queuedJobs.find((j) => j.name === "extract-facts");
  assert.equal(extract?.data.taskId, "t1");
  assert.equal(extract?.data.outputMessage, "done");
});

test("assembleResult: saves the result as an assistant message when the task has a conversation", async () => {
  resetState();
  dbState.conversationId = "conv-9";
  dbState.completedSubtasks = [
    { key: "only", output: "hello there", depends_on: [], assistant_id: "a-7" },
  ];
  await assembleResult("t1");
  assert.equal(insertedMessages.length, 1);
  assert.equal(insertedMessages[0].conversation_id, "conv-9");
  assert.equal(insertedMessages[0].task_id, "t1");
  assert.equal(insertedMessages[0].role, "assistant");
  assert.equal(insertedMessages[0].content, "hello there");
  assert.equal(insertedMessages[0].assistant_id, "a-7");
});

test("assembleResult: writes the memory embedding with the forced cloud override", async () => {
  resetState();
  dbState.completedSubtasks = [
    { key: "only", output: "embedded output", depends_on: [], assistant_id: null },
  ];
  await assembleResult("t1");

  assert.equal(embeddingCalls.length, 1);
  // tasks.embedding is vector(1536): a local 768-dim write would fail,
  // so the cloud override is load-bearing, not a preference.
  assert.equal(embeddingCalls[0].opts?.modelOverride, "cloud");
  assert.ok(embeddingCalls[0].text.includes("original request"));
  assert.ok(embeddingCalls[0].text.includes("embedded output"));

  assert.equal(dbState.embeddingUpdates.length, 1);
  assert.equal(dbState.embeddingUpdates[0].params[0], "[0.25,0.5]");
});
