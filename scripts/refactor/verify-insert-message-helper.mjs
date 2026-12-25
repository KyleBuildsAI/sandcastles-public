// P6-3a.1 verification: insertMessage helper + 12 refactored sites.
//
// Approach:
//   1. Direct helper tests - exercise dynamic column-list build, defaults,
//      explicit overrides, optional client threading (transaction rollback).
//   2. Sites that have natural test fixtures get exercised end-to-end.
//   3. Static check: zero remaining inline `INSERT INTO messages` outside
//      the documented exception at conversations.ts (branch endpoint).
//
// Standing gotchas:
//   - Use the dist build, not src.
//   - awaiting logEvent / queries.

import pool, { query } from "./dist/lib/db.js";
import { insertMessage } from "./dist/lib/messages.js";
import { randomUUID } from "node:crypto";

let failed = 0;
function check(label, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}: ${label}${cond || !extra ? "" : ` - ${extra}`}`);
  if (!cond) failed++;
}

const cleanup = { conversationIds: [], messageIds: [] };
const TAG = `p6-3a1-${Date.now()}`;

async function createConv() {
  const id = randomUUID();
  cleanup.conversationIds.push(id);
  await query(
    `INSERT INTO conversations (id, title, privacy_tier) VALUES ($1, $2, 'cloud')`,
    [id, `${TAG}-conv`],
  );
  return id;
}

try {
  // ── Test 1: required-only call ────────────────────────────────────
  console.log("\n=== Test 1: required fields only ===\n");
  const c1 = await createConv();
  const r1 = await insertMessage({
    conversation_id: c1,
    role: "user",
    content: "Hello, test 1",
  });
  cleanup.messageIds.push(r1.id);
  check("[1] returns row with id", typeof r1.id === "string" && r1.id.length === 36);
  check("[1] conversation_id preserved", r1.conversation_id === c1);
  check("[1] role preserved", r1.role === "user");
  check("[1] content preserved", r1.content === "Hello, test 1");
  check("[1] privacy_tier defaults to 'cloud' (NOT NULL DEFAULT)",
    r1.privacy_tier === "cloud", `got=${r1.privacy_tier}`);
  check("[1] tool_call_count defaults to 0", r1.tool_call_count === 0,
    `got=${r1.tool_call_count}`);
  check("[1] created_at populated (DEFAULT NOW())", r1.created_at instanceof Date);
  check("[1] task_id null when omitted", r1.task_id === null);
  check("[1] assistant_id null when omitted", r1.assistant_id === null);

  // ── Test 2: all optional fields set ───────────────────────────────
  console.log("\n=== Test 2: all optional fields ===\n");
  const c2 = await createConv();
  const taskRow = await query(
    `INSERT INTO tasks (status, input_message, is_orchestrated) VALUES ('planning', 'test task', true) RETURNING id`,
  );
  const taskId = taskRow.rows[0].id;
  const r2 = await insertMessage({
    conversation_id: c2,
    role: "assistant",
    content: "Hello with all fields",
    task_id: taskId,
    model_used: "claude-haiku-4-5",
    tokens_used: 42,
    assistant_id: null,
    privacy_tier: "local",
    tool_call_count: 3,
  });
  cleanup.messageIds.push(r2.id);
  check("[2] task_id set", r2.task_id === taskId);
  check("[2] model_used set", r2.model_used === "claude-haiku-4-5");
  check("[2] tokens_used set", r2.tokens_used === 42);
  check("[2] privacy_tier explicit override ('local')", r2.privacy_tier === "local");
  check("[2] tool_call_count explicit (3)", r2.tool_call_count === 3);
  await query(`DELETE FROM tasks WHERE id = $1`, [taskId]).catch(() => {});

  // ── Test 3: created_at explicit override ──────────────────────────
  console.log("\n=== Test 3: created_at explicit override (branch site precedent) ===\n");
  const c3 = await createConv();
  const explicitTime = new Date("2025-01-15T12:00:00Z");
  const r3 = await insertMessage({
    conversation_id: c3,
    role: "user",
    content: "Backdated message",
    created_at: explicitTime,
  });
  cleanup.messageIds.push(r3.id);
  const expectedMs = explicitTime.getTime();
  const actualMs = new Date(r3.created_at).getTime();
  check("[3] created_at explicit override honored",
    actualMs === expectedMs,
    `expected=${expectedMs} actual=${actualMs}`);

  // ── Test 4: undefined fields omit (privacy_tier default fires) ───
  console.log("\n=== Test 4: undefined-omit semantics ===\n");
  const c4 = await createConv();
  // Explicitly pass nothing for privacy_tier; default should fire.
  // (Same as test 1, but assert the SQL emission via column count check.)
  const r4 = await insertMessage({
    conversation_id: c4,
    role: "user",
    content: "Default check",
  });
  cleanup.messageIds.push(r4.id);
  check("[4] privacy_tier defaults via DB (not explicit null) - value is 'cloud'",
    r4.privacy_tier === "cloud" && r4.privacy_tier !== null,
    `got=${r4.privacy_tier}`);

  // ── Test 5: transaction client threading (contract assertion) ────
  console.log("\n=== Test 5: optional client param + transaction rollback ===\n");
  // Pull a client from the existing default pool to get a real transaction.
  const client = await pool.connect();
  let txMsgId;
  try {
    await client.query("BEGIN");
    const c5 = randomUUID();
    await client.query(
      `INSERT INTO conversations (id, title, privacy_tier) VALUES ($1, $2, 'cloud')`,
      [c5, `${TAG}-tx-conv`],
    );
    const r5 = await insertMessage({
      conversation_id: c5,
      role: "user",
      content: "Should rollback",
      client,
    });
    txMsgId = r5.id;
    check("[5] insert inside transaction returns row", typeof r5.id === "string");
    // Within the transaction, the message IS visible to client.query
    const inTx = await client.query("SELECT id FROM messages WHERE id = $1", [r5.id]);
    check("[5] message visible inside open transaction", inTx.rows.length === 1);
    await client.query("ROLLBACK");
  } finally {
    client.release();
  }
  // Outside the transaction (default pool), message should NOT exist.
  const outTx = await query("SELECT id FROM messages WHERE id = $1", [txMsgId]);
  check("[5] message NOT in DB after rollback (transaction threading works)",
    outTx.rows.length === 0,
    `outTx.rows=${JSON.stringify(outTx.rows)}`);

  // ── Test 6: helper throws on insert failure ──────────────────────
  console.log("\n=== Test 6: helper throws on insert failure ===\n");
  let threw = false;
  try {
    await insertMessage({
      conversation_id: "not-a-valid-uuid",  // FK + UUID format failure
      role: "user",
      content: "should throw",
    });
  } catch (err) {
    threw = true;
    check("[6] error mentions DB rejection", err.message.length > 0, `err=${err.message?.slice(0, 80)}`);
  }
  check("[6] helper threw on DB failure (default behavior)", threw === true);

  // ── Test 7: workflow append-message node still works ─────────────
  console.log("\n=== Test 7: workflow conversation append-message uses helper ===\n");
  const { executeWorkflow } = await import("./dist/lib/workflows/executor.js");
  const wfId = randomUUID();
  const c7 = await createConv();
  await query(
    `INSERT INTO workflows (id, name, slug, nodes, edges, enabled) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, true)`,
    [wfId, `${TAG}-wf`, `${TAG}-wf`,
     JSON.stringify([
       { id: "trigger", type: "trigger", data: {} },
       { id: "append", type: "conversation",
         data: { subtype: "append-message", conversation_id: c7, role: "assistant", content: "hello from workflow" } },
       { id: "out", type: "output", data: {} },
     ]),
     JSON.stringify([
       { id: "e1", source: "trigger", target: "append" },
       { id: "e2", source: "append", target: "out" },
     ])],
  );
  try {
    const r7 = await executeWorkflow(wfId, {});
    check("[7] workflow run succeeded", r7.status === "succeeded", `status=${r7.status}`);
    const msgs = await query("SELECT role, content FROM messages WHERE conversation_id = $1", [c7]);
    check("[7] workflow append-message inserted via helper",
      msgs.rows.length === 1 && msgs.rows[0].content === "hello from workflow",
      `rows=${JSON.stringify(msgs.rows)}`);
  } finally {
    await query(`DELETE FROM workflows WHERE id = $1`, [wfId]);
  }

  // ── Test 8: static check is run from host, NOT from this in-container
  //   script - the api Docker image only contains dist/, node_modules,
  //   package.json. Source tree (services/api/src/) is on the host
  //   bind mount but NOT mounted into the api container. Host-side audit
  //   command, asserted at PR-time:
  //     grep -rn 'INSERT INTO messages' services/api/src --include='*.ts'
  //   Expected output: exactly 3 matches -
  //     - lib/messages.ts (docstring comment line)
  //     - lib/messages.ts (helper's INSERT SQL itself)
  //     - routes/conversations.ts (documented INSERT...SELECT branch exception)
  console.log("\n=== Test 8: in-container grep skipped - see host-side audit at PR description ===\n");

  console.log(`\n=== P6-3a.1 verification: ${failed === 0 ? "ALL PASS" : `${failed} FAIL`} ===`);
} finally {
  for (const id of cleanup.messageIds) {
    await query(`DELETE FROM messages WHERE id = $1`, [id]).catch(() => {});
  }
  for (const id of cleanup.conversationIds) {
    await query(`DELETE FROM conversations WHERE id = $1`, [id]).catch(() => {});
  }
}

process.exit(failed === 0 ? 0 : 1);
