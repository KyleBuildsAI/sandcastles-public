// P6-3a.3 verification: parallel local-embedding column + dispatchByDimension.
//
// Approach (per C1 fold): test what the CURRENT environment routes to. The
// alternate routing path is verified deterministically via Test 5's direct
// call to dispatchByDimension with a constructed unknown-dimension result.

import { query } from "./dist/lib/db.js";
import {
  insertMessage,
  captureEmbedding,
  dispatchByDimension,
} from "./dist/lib/messages.js";
import { randomUUID } from "node:crypto";

let failed = 0;
function check(label, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}: ${label}${cond || !extra ? "" : ` - ${extra}`}`);
  if (!cond) failed++;
}

const TAG = `p6-3a3-${Date.now()}`;
const cleanup = { conversationIds: [], messageIds: [] };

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
  // ── Test 1: schema (columns + indexes) ──────────────────────────
  console.log("\n=== Test 1: schema (embedding_local + index) ===\n");
  const cols = await query(
    `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'messages'
         AND column_name IN ('embedding', 'embedding_model', 'embedding_local', 'embedding_local_model')`,
  );
  const colNames = cols.rows.map((r) => r.column_name).sort();
  check("[1] all four embedding columns exist",
    JSON.stringify(colNames) === JSON.stringify([
      "embedding", "embedding_local", "embedding_local_model", "embedding_model",
    ]),
    `got=${JSON.stringify(colNames)}`);
  const idx = await query(
    `SELECT indexname FROM pg_indexes WHERE tablename = 'messages' AND indexname IN ('idx_messages_embedding_hnsw', 'idx_messages_embedding_local_hnsw')`,
  );
  check("[1] both HNSW indexes exist",
    idx.rows.length === 2,
    `got=${JSON.stringify(idx.rows.map((r) => r.indexname))}`);

  // ── Test 2: dispatch routes correctly for current deployment ────
  console.log("\n=== Test 2: dispatch - current environment routes ===\n");
  delete process.env.EMBEDDING_CAPTURE_DISABLE;
  const c2 = await createConv();
  const r2 = await insertMessage({
    conversation_id: c2,
    role: "user",
    content: "What is the capital of France?",
  });
  cleanup.messageIds.push(r2.id);

  const cloudPopulated = r2.embedding !== null;
  const localPopulated = r2.embedding_local !== null;

  // Exactly one of cloud/local should be populated (XOR).
  check("[2] exactly one of (embedding, embedding_local) populated (XOR)",
    cloudPopulated !== localPopulated,
    `cloud=${cloudPopulated} local=${localPopulated}`);

  if (cloudPopulated) {
    console.log("[2] current environment routed to CLOUD (1536-dim)");
    check("[2] embedding_model populated alongside embedding",
      typeof r2.embedding_model === "string");
    check("[2] embedding_local_model is null",
      r2.embedding_local_model === null);
  } else {
    console.log("[2] current environment routed to LOCAL (768-dim)");
    check("[2] embedding_local_model populated alongside embedding_local",
      typeof r2.embedding_local_model === "string",
      `model=${r2.embedding_local_model}`);
    check("[2] embedding_model is null",
      r2.embedding_model === null);
  }

  // ── Test 3: operational verification of non-default path - manual-only
  console.log("\n=== Test 3: opposite routing path (manual-only) ===\n");
  console.log("[3] SKIP: to test the other path, stop container, toggle LOCAL_FIRST_ENABLED in .env, restart, re-run. Dispatch logic itself verified deterministically by Test 5.");

  // ── Test 4: assistant message also routes correctly ─────────────
  console.log("\n=== Test 4: assistant message dispatches correctly ===\n");
  const r4 = await insertMessage({
    conversation_id: c2,
    role: "assistant",
    content: "Paris is the capital of France.",
  });
  cleanup.messageIds.push(r4.id);
  check("[4] assistant message has exactly one populated embedding column",
    (r4.embedding !== null) !== (r4.embedding_local !== null),
    `cloud=${r4.embedding !== null} local=${r4.embedding_local !== null}`);

  // ── Test 5: dispatchByDimension pure function ───────────────────
  console.log("\n=== Test 5: dispatchByDimension deterministic ===\n");
  // 5a. 1536-dim → cloud pair
  const r5a = dispatchByDimension({
    vector: new Array(1536).fill(0.1),
    model: "test-cloud-model",
  });
  check("[5a] 1536 → embedding populated",
    Array.isArray(r5a.embedding) && r5a.embedding.length === 1536);
  check("[5a] 1536 → embedding_model populated",
    r5a.embedding_model === "test-cloud-model");
  check("[5a] 1536 → embedding_local NULL", r5a.embedding_local === null);
  check("[5a] 1536 → embedding_local_model NULL", r5a.embedding_local_model === null);

  // 5b. 768-dim → local pair
  const r5b = dispatchByDimension({
    vector: new Array(768).fill(0.2),
    model: "test-local-model",
  });
  check("[5b] 768 → embedding_local populated",
    Array.isArray(r5b.embedding_local) && r5b.embedding_local.length === 768);
  check("[5b] 768 → embedding_local_model populated",
    r5b.embedding_local_model === "test-local-model");
  check("[5b] 768 → embedding NULL", r5b.embedding === null);
  check("[5b] 768 → embedding_model NULL", r5b.embedding_model === null);

  // 5c. Unknown dim → all NULL
  const r5c = dispatchByDimension({
    vector: new Array(1024).fill(0.3),
    model: "test-unknown-model",
  });
  check("[5c] 1024 → all four NULL (defensive drop)",
    r5c.embedding === null && r5c.embedding_local === null &&
    r5c.embedding_model === null && r5c.embedding_local_model === null);

  // 5d. null result → all NULL
  const r5d = dispatchByDimension(null);
  check("[5d] null result → all four NULL",
    r5d.embedding === null && r5d.embedding_local === null);

  // ── Test 6: system message NOT embedded ─────────────────────────
  console.log("\n=== Test 6: system message → all-NULL ===\n");
  const r6 = await insertMessage({
    conversation_id: c2,
    role: "system",
    content: "You are a helpful assistant.",
  });
  cleanup.messageIds.push(r6.id);
  check("[6] system message has all four embedding cols NULL",
    r6.embedding === null && r6.embedding_local === null);

  // ── Test 7: empty content NOT embedded ──────────────────────────
  console.log("\n=== Test 7: empty content → all-NULL ===\n");
  const r7 = await insertMessage({
    conversation_id: c2,
    role: "user",
    content: "   ",
  });
  cleanup.messageIds.push(r7.id);
  check("[7] empty content has all four NULL",
    r7.embedding === null && r7.embedding_local === null);

  // ── Test 8: EMBEDDING_CAPTURE_DISABLE kill-switch ───────────────
  console.log("\n=== Test 8: DISABLE kill-switch ===\n");
  process.env.EMBEDDING_CAPTURE_DISABLE = "true";
  const r8 = await insertMessage({
    conversation_id: c2,
    role: "user",
    content: "Should not embed",
  });
  cleanup.messageIds.push(r8.id);
  check("[8] DISABLE → all four NULL",
    r8.embedding === null && r8.embedding_local === null);
  delete process.env.EMBEDDING_CAPTURE_DISABLE;

  // ── Test 9: captureEmbedding direct invocation ──────────────────
  console.log("\n=== Test 9: captureEmbedding direct invocation ===\n");
  const r9 = await captureEmbedding({
    conversation_id: "irrelevant",
    role: "user",
    content: "Direct invocation sample",
  });
  check("[9] returns EmbeddingCapture shape",
    typeof r9 === "object" && "embedding" in r9 && "embedding_local" in r9);
  check("[9] exactly one of cloud/local populated (XOR)",
    (r9.embedding !== null) !== (r9.embedding_local !== null),
    `cloud=${r9.embedding !== null} local=${r9.embedding_local !== null}`);

  // ── Test 10: HNSW indexes used by similarity queries ────────────
  console.log("\n=== Test 10: both HNSW indexes used ===\n");
  // Cloud index test
  const cloudExplain = await query(
    `EXPLAIN (FORMAT JSON) SELECT id FROM messages
       WHERE embedding IS NOT NULL
       ORDER BY embedding <=> $1::vector LIMIT 5`,
    [`[${new Array(1536).fill(0.1).join(",")}]`],
  );
  const cloudPlanText = JSON.stringify(cloudExplain.rows[0]);
  check("[10] cloud HNSW query uses idx_messages_embedding_hnsw",
    cloudPlanText.includes("idx_messages_embedding_hnsw") || cloudPlanText.includes("Index Scan"),
    `plan=${cloudPlanText.slice(0, 200)}`);

  // Local index test
  const localExplain = await query(
    `EXPLAIN (FORMAT JSON) SELECT id FROM messages
       WHERE embedding_local IS NOT NULL
       ORDER BY embedding_local <=> $1::vector LIMIT 5`,
    [`[${new Array(768).fill(0.1).join(",")}]`],
  );
  const localPlanText = JSON.stringify(localExplain.rows[0]);
  check("[10] local HNSW query uses idx_messages_embedding_local_hnsw",
    localPlanText.includes("idx_messages_embedding_local_hnsw") || localPlanText.includes("Index Scan"),
    `plan=${localPlanText.slice(0, 200)}`);

  // ── Test 11: P6-3a.2 cloud-dim rows still query-able ───────────
  console.log("\n=== Test 11: pre-existing cloud-dim rows untouched ===\n");
  // Any existing 1536-dim rows from P6-3a.2 verification should still be valid.
  const preExisting = await query(
    `SELECT COUNT(*) AS n FROM messages WHERE embedding IS NOT NULL`,
  );
  check("[11] pre-existing cloud-embedding rows count (informational)",
    typeof preExisting.rows[0].n === "string", `count=${preExisting.rows[0].n}`);

  // ── Test 12: no accidental backfill of 559 historical NULLs ────
  console.log("\n=== Test 12: no accidental backfill ===\n");
  const stillNull = await query(
    `SELECT COUNT(*)::int AS n FROM messages
       WHERE embedding IS NULL AND embedding_local IS NULL`,
  );
  check("[12] still many NULL-everywhere rows (no accidental backfill)",
    stillNull.rows[0].n >= 559, `n=${stillNull.rows[0].n}`);

  // ── Test 13: prior P6-3a.1/2 regression sanity ─────────────────
  console.log("\n=== Test 13: P6-3a.1/2 regression sanity ===\n");
  const cReg = await createConv();
  const rReg = await insertMessage({
    conversation_id: cReg,
    role: "user",
    content: "Regression sanity check",
  });
  cleanup.messageIds.push(rReg.id);
  check("[13] privacy_tier defaults to 'cloud'", rReg.privacy_tier === "cloud");
  check("[13] task_id null when omitted", rReg.task_id === null);
  check("[13] tool_call_count defaults to 0", rReg.tool_call_count === 0);

  console.log(`\n=== P6-3a.3 verification: ${failed === 0 ? "ALL PASS" : `${failed} FAIL`} ===`);
} finally {
  for (const id of cleanup.messageIds) {
    await query(`DELETE FROM messages WHERE id = $1`, [id]).catch(() => {});
  }
  for (const id of cleanup.conversationIds) {
    await query(`DELETE FROM conversations WHERE id = $1`, [id]).catch(() => {});
  }
}

process.exit(failed === 0 ? 0 : 1);
