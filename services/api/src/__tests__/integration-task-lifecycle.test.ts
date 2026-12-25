/**
 * Integration - orchestrated task lifecycle against REAL Postgres.
 *
 * Drives the production code path end to end with the LLM and the BullMQ
 * transport mocked, everything else real:
 *
 *   processPlan (routes/tasks.ts)  -> plan persisted, subtasks inserted
 *   subtaskProcessor (lib/worker.ts) -> executes jobs from a fake queue
 *   executor.ts                     -> state transitions in Postgres
 *
 * Scenarios:
 *   1. happy path: planning -> executing -> completed, result assembled,
 *      assistant message written back to the conversation
 *   2. tier-3 approval gate: subtask parks in awaiting_input, PIN approve
 *      resumes it to completion
 *   3. bounded re-plan: three straight model failures exhaust
 *      MAX_REPLAN_ATTEMPTS and fail the task
 *   4. task timeout: a stale task is failed and its subtasks cancelled
 *
 * REQUIRES: TEST_DATABASE_URL pointing at a dedicated test database
 * (scripts/test-integration.sh creates it as a schema-only clone of the
 * live DB). The live LLM, Redis, and API are never touched: chatCompletion
 * and the queue module are mocked before any import.
 */
import { test, mock, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import bcrypt from "bcryptjs";

if (!process.env.TEST_DATABASE_URL) {
  throw new Error(
    "TEST_DATABASE_URL is not set. Run via `npm run test:integration` " +
    "(scripts/test-integration.sh) or export TEST_DATABASE_URL yourself. " +
    "NEVER point it at the live sandcastles database."
  );
}
// lib/db.js reads DATABASE_URL at import time; repoint it at the test DB
// before anything imports it.
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

// ── LLM mock: scripted planner + executor responses ────────────────────────

interface LlmCall {
  messages: Array<{ role: string; content: string | null }>;
  model?: string;
  options?: Record<string, unknown>;
}

const llmCalls: LlmCall[] = [];
let planResponses: Array<() => string> = [];
let execResponses: Array<() => string> = [];

mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (
      messages: Array<{ role: string; content: string | null }>,
      model?: string,
      options?: Record<string, unknown>,
    ) => {
      llmCalls.push({ messages, model, options });
      const routingContext = (options?.routingContext ?? {}) as { context?: string };
      const isPlanner = routingContext.context === "orchestrator";
      const next = isPlanner ? planResponses.shift() : execResponses.shift();
      if (!next) {
        throw new Error(`Unexpected ${isPlanner ? "planner" : "execution"} LLM call in test`);
      }
      const content = next(); // scripted responses may throw to simulate model failure
      return {
        content,
        model: "mock-model",
        input_tokens: 10,
        output_tokens: 5,
        cost_usd: 0,
        routing_reason: "mock",
        fallback_used: false,
        tool_call_count: 0,
      };
    },
    testConnection: async () => undefined,
    _testing: {},
  },
});

// ── queue mock: in-memory transport instead of BullMQ/Redis ───────────────

const pendingJobs: Array<{ name: string; data: Record<string, unknown> }> = [];
const backgroundJobs: Array<{ name: string; data: Record<string, unknown> }> = [];

mock.module("../lib/queue.js", {
  namedExports: {
    taskQueue: {
      add: async (name: string, data: Record<string, unknown>) => {
        pendingJobs.push({ name, data });
      },
    },
    syncRepeatableCron: async () => undefined,
    createWorker: () => ({ close: async () => undefined }),
    kairosQueue: { add: async () => undefined },
    createKairosWorker: () => ({ close: async () => undefined }),
    connection: {},
  },
});

// ── Peripherals: capture or neutralize ─────────────────────────────────────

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

mock.module("../lib/embeddings.js", {
  namedExports: {
    isEmbeddingEnabled: () => false,
    generateEmbedding: async () => null,
    generateEmbeddingDetailed: async () => ({ vector: null, model: null }),
    searchSimilar: async () => [],
  },
});

mock.module("../lib/auth.js", {
  namedExports: { bumpSessionEpoch: async () => undefined },
});

mock.module("../lib/memory/core-memory.js", {
  namedExports: { formatCoreMemoryForPrompt: async () => "" },
});
mock.module("../lib/memory/fact-search.js", {
  namedExports: {
    getRelevantFacts: async () => [],
    formatFactsForPrompt: () => "",
  },
});
mock.module("../lib/prompt/user-context.js", {
  namedExports: { renderUserContextBlock: async () => "" },
});

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => Promise.resolve(undefined) },
});

// ── Real modules under test (imported after env + mocks are in place) ─────

const { processPlan } = await import("../routes/tasks.js");
const { subtaskProcessor } = await import("../lib/worker.js");
const { resolveApproval } = await import("../lib/approval.js");
const dbPool = (await import("../lib/db.js")).default;
const { query } = await import("../lib/db.js");

// ── Test harness ───────────────────────────────────────────────────────────

const testPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });

let assistantId = "";

async function resetDatabase(): Promise<void> {
  await testPool.query(
    "TRUNCATE TABLE tasks, subtasks, approvals, conversations, messages, approval_config, log_entries, cost_log CASCADE"
  );
  await testPool.query("DELETE FROM assistants");
  const seeded = await testPool.query<{ id: string }>(
    `INSERT INTO assistants (name, slug, description, system_prompt, is_default, enabled, routing_tier)
     VALUES ('General', 'general', 'General-purpose test assistant', 'You are a test assistant.', true, true, 'balanced')
     RETURNING id`
  );
  assistantId = seeded.rows[0].id;
  llmCalls.length = 0;
  planResponses = [];
  execResponses = [];
  pendingJobs.length = 0;
  backgroundJobs.length = 0;
  wsEvents.length = 0;
}

/** Run queued execute-subtask jobs through the real worker processor until
 *  the queue is quiet. Background analytics jobs are set aside, never run. */
async function drainQueue(maxSteps = 25): Promise<void> {
  for (let step = 0; step < maxSteps; step++) {
    const job = pendingJobs.shift();
    if (!job) return;
    if (job.name === "execute-subtask") {
      await subtaskProcessor({ name: job.name, data: job.data } as Parameters<typeof subtaskProcessor>[0]);
    } else {
      backgroundJobs.push(job);
    }
  }
  throw new Error(`queue did not drain within ${maxSteps} steps`);
}

async function createTask(message: string): Promise<{ taskId: string; conversationId: string }> {
  const conv = await testPool.query<{ id: string }>(
    "INSERT INTO conversations (title) VALUES ($1) RETURNING id", [message.slice(0, 100)]
  );
  const conversationId = conv.rows[0].id;
  const task = await testPool.query<{ id: string }>(
    "INSERT INTO tasks (status, input_message, is_orchestrated) VALUES ('planning', $1, true) RETURNING id",
    [message]
  );
  const taskId = task.rows[0].id;
  await testPool.query(
    "INSERT INTO messages (conversation_id, role, content, task_id) VALUES ($1, 'user', $2, $3)",
    [conversationId, message, taskId]
  );
  return { taskId, conversationId };
}

function singleStepPlan(key = "answer", approval: Record<string, unknown> | null = null): string {
  return JSON.stringify({
    reasoning: "One step is enough.",
    subtasks: [
      { key, description: "Answer the request directly.", assistant: "general", depends_on: [], approval },
    ],
  });
}

before(async () => {
  // Guard rail: refuse to run against a database not named *_test.
  const dbName = await testPool.query<{ db: string }>("SELECT current_database() AS db");
  if (!dbName.rows[0].db.endsWith("_test")) {
    throw new Error(`TEST_DATABASE_URL points at '${dbName.rows[0].db}', expected a *_test database. Aborting.`);
  }
});

after(async () => {
  await dbPool.end();
  await testPool.end();
});

// ── Scenario 1: happy path ─────────────────────────────────────────────────

test("lifecycle: planning -> executing -> completed with assembled result", async () => {
  await resetDatabase();
  const { taskId, conversationId } = await createTask("Say the word OK.");

  planResponses = [() => singleStepPlan()];
  execResponses = [() => "Test output result"];

  await processPlan(taskId, "Say the word OK.", conversationId);

  // Plan persisted, task moved to executing, one ready subtask enqueued.
  const afterPlan = await testPool.query<{ status: string; plan: unknown }>(
    "SELECT status, plan FROM tasks WHERE id = $1", [taskId]
  );
  assert.equal(afterPlan.rows[0].status, "executing");
  assert.ok(afterPlan.rows[0].plan, "plan JSON persisted");
  assert.equal(pendingJobs.filter((j) => j.name === "execute-subtask").length, 1);

  await drainQueue();

  const task = await testPool.query<{ status: string; result: string; completed_at: Date | null }>(
    "SELECT status, result, completed_at FROM tasks WHERE id = $1", [taskId]
  );
  assert.equal(task.rows[0].status, "completed");
  assert.equal(task.rows[0].result, "Test output result");
  assert.ok(task.rows[0].completed_at, "completed_at stamped");

  const subtasks = await testPool.query<{ status: string; output: string; model_used: string; input_tokens: number; output_tokens: number }>(
    "SELECT status, output, model_used, input_tokens, output_tokens FROM subtasks WHERE task_id = $1", [taskId]
  );
  assert.equal(subtasks.rows.length, 1);
  assert.equal(subtasks.rows[0].status, "completed");
  assert.equal(subtasks.rows[0].output, "Test output result");
  assert.equal(subtasks.rows[0].model_used, "mock-model");
  assert.equal(subtasks.rows[0].input_tokens, 10);
  assert.equal(subtasks.rows[0].output_tokens, 5);

  // Result written back into the conversation as an assistant message.
  const assistantMsg = await testPool.query<{ content: string }>(
    "SELECT content FROM messages WHERE task_id = $1 AND role = 'assistant'", [taskId]
  );
  assert.equal(assistantMsg.rows.length, 1);
  assert.equal(assistantMsg.rows[0].content, "Test output result");

  // Exactly one planner call and one execution call; the planner saw the
  // orchestrator system prompt, the executor saw the subtask envelope.
  assert.equal(llmCalls.length, 2);
  assert.ok(String(llmCalls[0].messages[0].content).includes("SandCastles Orchestrator"));
  assert.ok(String(llmCalls[1].messages[1].content).includes("## Your Task"));

  // Follow-up analytics enqueued but never executed by this test.
  const bgNames = backgroundJobs.map((j) => j.name);
  assert.ok(bgNames.includes("extract-facts"));
  assert.ok(bgNames.includes("detect-pattern"));

  const wsTypes = wsEvents.map((e) => e.type);
  assert.ok(wsTypes.includes("task_update"));
  assert.ok(wsTypes.includes("subtask_update"));
  assert.ok(wsTypes.includes("task_complete"));
});

// ── Scenario 2: tier-3 approval gate with PIN resume ───────────────────────

test("lifecycle: tier-3 approval parks the task; PIN approval resumes it to completion", async () => {
  await resetDatabase();

  // Store the approval PIN the way lib/approval.ts setPin would.
  const pinHash = await bcrypt.hash("1234", 4);
  await testPool.query("INSERT INTO approval_config (pin_hash) VALUES ($1)", [pinHash]);

  const { taskId, conversationId } = await createTask("Delete the old exports folder.");
  planResponses = [
    () => singleStepPlan("wipe", { tier: 3, category: "deletion", reason: "Deletes user data" }),
  ];
  execResponses = [() => "Folder deleted."];

  await processPlan(taskId, "Delete the old exports folder.", conversationId);
  await drainQueue();

  // Parked: approval row exists, subtask and task await input, no LLM
  // execution call has happened (only the planner ran).
  const approvals = await testPool.query<{ id: string; tier: number; status: string; pin_required: boolean }>(
    "SELECT a.id, a.tier, a.status, a.pin_required FROM approvals a JOIN subtasks s ON a.subtask_id = s.id WHERE s.task_id = $1",
    [taskId]
  );
  assert.equal(approvals.rows.length, 1);
  assert.equal(approvals.rows[0].tier, 3);
  assert.equal(approvals.rows[0].pin_required, true);
  assert.equal(approvals.rows[0].status, "pending");

  const parked = await testPool.query<{ t: string; s: string }>(
    "SELECT t.status AS t, s.status AS s FROM tasks t JOIN subtasks s ON s.task_id = t.id WHERE t.id = $1",
    [taskId]
  );
  assert.equal(parked.rows[0].t, "awaiting_input");
  assert.equal(parked.rows[0].s, "awaiting_input");
  assert.equal(llmCalls.length, 1, "no execution before approval");
  assert.ok(wsEvents.some((e) => e.type === "approval_request"));

  // Approve with the correct PIN: subtask re-queues and runs to completion.
  await resolveApproval(approvals.rows[0].id, "approved", "1234");
  await drainQueue();

  const final = await testPool.query<{ status: string; result: string }>(
    "SELECT status, result FROM tasks WHERE id = $1", [taskId]
  );
  assert.equal(final.rows[0].status, "completed");
  assert.equal(final.rows[0].result, "Folder deleted.");
});

test("lifecycle: rejecting the approval fails the task and cancels remaining subtasks", async () => {
  await resetDatabase();
  const { taskId, conversationId } = await createTask("Delete everything.");
  planResponses = [
    () => singleStepPlan("wipe", { tier: 3, category: "deletion", reason: "Deletes user data" }),
  ];

  await processPlan(taskId, "Delete everything.", conversationId);
  await drainQueue();

  const approval = await testPool.query<{ id: string }>(
    "SELECT a.id FROM approvals a JOIN subtasks s ON a.subtask_id = s.id WHERE s.task_id = $1", [taskId]
  );
  await resolveApproval(approval.rows[0].id, "rejected");

  const task = await testPool.query<{ status: string; error_details: { error?: string } }>(
    "SELECT status, error_details FROM tasks WHERE id = $1", [taskId]
  );
  assert.equal(task.rows[0].status, "failed");
  assert.ok(String(task.rows[0].error_details?.error).includes("rejected"));

  const subtask = await testPool.query<{ status: string }>(
    "SELECT status FROM subtasks WHERE task_id = $1", [taskId]
  );
  assert.equal(subtask.rows[0].status, "cancelled");
});

// ── Scenario 3: bounded re-plan on repeated model failure ──────────────────

test("lifecycle: three model failures exhaust the re-plan budget and fail the task", async () => {
  await resetDatabase();
  const { taskId, conversationId } = await createTask("Do a thing that keeps failing.");

  planResponses = [
    () => singleStepPlan("step-a"),
    () => singleStepPlan("step-b"), // re-plan 1
    () => singleStepPlan("step-c"), // re-plan 2
  ];
  const boom = (): string => { throw new Error("model exploded"); };
  execResponses = [boom, boom, boom];

  await processPlan(taskId, "Do a thing that keeps failing.", conversationId);
  await drainQueue();

  const task = await testPool.query<{ status: string; error_details: { error?: string } }>(
    "SELECT status, error_details FROM tasks WHERE id = $1", [taskId]
  );
  assert.equal(task.rows[0].status, "failed");
  assert.equal(task.rows[0].error_details?.error, "model exploded");

  // One failed subtask per attempt, attempts 1..3, no survivors.
  const subtasks = await testPool.query<{ key: string; status: string; attempt: number }>(
    "SELECT key, status, attempt FROM subtasks WHERE task_id = $1 ORDER BY attempt", [taskId]
  );
  assert.deepEqual(
    subtasks.rows.map((r) => [r.key, r.status, r.attempt]),
    [["step-a", "failed", 1], ["step-b", "failed", 2], ["step-c", "failed", 3]]
  );

  // 3 planner calls (initial + 2 re-plans), 3 failed execution calls.
  assert.equal(llmCalls.length, 6);
  assert.equal(planResponses.length, 0);
  assert.equal(execResponses.length, 0);

  assert.ok(backgroundJobs.some((j) => j.name === "analyze-failure"));
});

// ── Scenario 4: task timeout ───────────────────────────────────────────────

test("lifecycle: a stale task is failed by the worker timeout guard", async () => {
  await resetDatabase();
  const { taskId } = await createTask("Started long ago.");

  // Backdate the task well past ORCHESTRATOR_TIMEOUT_MS (default 10 min).
  await testPool.query(
    "UPDATE tasks SET status = 'executing', created_at = NOW() - INTERVAL '2 hours' WHERE id = $1",
    [taskId]
  );
  const st = await testPool.query<{ id: string }>(
    `INSERT INTO subtasks (task_id, key, description, assistant_id, status, depends_on)
     VALUES ($1, 'late', 'Too late to run.', $2, 'pending', '{}') RETURNING id`,
    [taskId, assistantId]
  );

  pendingJobs.push({ name: "execute-subtask", data: { taskId, subtaskId: st.rows[0].id } });
  await drainQueue();

  const task = await testPool.query<{ status: string; error_details: { error?: string } }>(
    "SELECT status, error_details FROM tasks WHERE id = $1", [taskId]
  );
  assert.equal(task.rows[0].status, "failed");
  assert.equal(task.rows[0].error_details?.error, "Task timed out");

  const subtask = await testPool.query<{ status: string; error_details: { error?: string } }>(
    "SELECT status, error_details FROM subtasks WHERE id = $1", [st.rows[0].id]
  );
  assert.equal(subtask.rows[0].status, "failed");
  assert.equal(subtask.rows[0].error_details?.error, "Task timed out");

  // No LLM call of any kind happened.
  assert.equal(llmCalls.length, 0);
});
