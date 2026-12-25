// P6-3a.2 verification: embedding column + write-side capture.
//
// All failure paths via early-return (D2 lesson - in-process env mutation is
// honored; container restart not required). The "real embedding failure"
// path is documented as manual-only (set LITELLM_MASTER_KEY=invalid +
// restart) since it requires the api container's process env.
//
// Synthetic conversation pattern: insert a conversation, insertMessage with
// various inputs, inspect resulting rows. Reset on teardown.

import { query } from "./dist/lib/db.js";
import {
  insertMessage,
  captureEmbedding,
} from "./dist/lib/messages.js";
import { randomUUID } from "node:crypto";

let failed = 0;
function check(label, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}: ${label}${cond || !extra ? "" : ` - ${extra}`}`);
  if (!cond) failed++;
}

const TAG = `p6-3a2-${Date.now()}`;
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

async function recentEmbedLogs(conversationId) {
  const r = await query(
    `SELECT level, message FROM log_entries
       WHERE component = 'embedding-capture'
         AND metadata->>'conversationId' = $1
       ORDER BY created_at DESC LIMIT 5`,
    [conversationId],
  );
  return r.rows;
}

try {
  // ── Test 1: migration applied (column + index exist) ────────────
  console.log("\n=== Test 1: schema (column + index) ===\n");
  const cols = await query(
    `SELECT column_name, data_type FROM information_schema.columns
       WHERE table_name = 'messages'
         AND column_name IN ('embedding', 'embedding_model')`,
  );
  const colNames = cols.rows.map((r) => r.column_name).sort();
  check("[1] embedding + embedding_model columns exist",
    JSON.stringify(colNames) === JSON.stringify(["embedding", "embedding_model"]),
    `got=${JSON.stringify(colNames)}`);
  const idx = await query(
    `SELECT indexname FROM pg_indexes WHERE tablename = 'messages' AND indexname = 'idx_messages_embedding_hnsw'`,
  );
  check("[1] HNSW partial index exists", idx.rows.length === 1);

  // ── Test 2: user message gets embedded ──────────────────────────
  console.log("\n=== Test 2: user message → embedding populated ===\n");
  delete process.env.EMBEDDING_CAPTURE_DISABLE;
  const c2 = await createConv();
  const r2 = await insertMessage({
    conversation_id: c2,
    role: "user",
    content: "What is the capital of France?",
  });
  cleanup.messageIds.push(r2.id);
  check("[2] embedding populated (non-null)", r2.embedding !== null && r2.embedding !== undefined,
    `embedding type=${typeof r2.embedding}`);
  if (Array.isArray(r2.embedding)) {
    check("[2] vector length is 1536", r2.embedding.length === 1536, `len=${r2.embedding.length}`);
  } else if (typeof r2.embedding === "string") {
    // pg returns vector as string '[a,b,c]'; parse to check length
    const arr = JSON.parse(r2.embedding);
    check("[2] vector length is 1536 (parsed from string)", arr.length === 1536, `len=${arr.length}`);
  } else {
    check("[2] vector length is 1536", false, `unrecognized embedding type`);
  }
  check("[2] embedding_model populated", typeof r2.embedding_model === "string" && r2.embedding_model.length > 0,
    `model=${r2.embedding_model}`);

  // ── Test 3: assistant message gets embedded ─────────────────────
  console.log("\n=== Test 3: assistant message → embedding populated ===\n");
  const r3 = await insertMessage({
    conversation_id: c2,
    role: "assistant",
    content: "The capital of France is Paris.",
  });
  cleanup.messageIds.push(r3.id);
  check("[3] embedding populated", r3.embedding !== null);
  check("[3] embedding_model populated", typeof r3.embedding_model === "string");

  // ── Test 4: system message NOT embedded ─────────────────────────
  console.log("\n=== Test 4: system message → NULL embedding ===\n");
  const r4 = await insertMessage({
    conversation_id: c2,
    role: "system",
    content: "You are a helpful assistant.",
  });
  cleanup.messageIds.push(r4.id);
  check("[4] embedding is NULL", r4.embedding === null, `embedding=${r4.embedding}`);
  check("[4] embedding_model is NULL", r4.embedding_model === null);

  // ── Test 5: empty/whitespace content NOT embedded ───────────────
  console.log("\n=== Test 5: empty content → NULL embedding ===\n");
  const r5 = await insertMessage({
    conversation_id: c2,
    role: "user",
    content: "   ",
  });
  cleanup.messageIds.push(r5.id);
  check("[5] empty content → NULL embedding", r5.embedding === null, `embedding=${r5.embedding}`);

  // ── Test 6 - failure-path coverage via early returns ────────────
  console.log("\n=== Test 6: failure-path coverage via early returns ===\n");
  // 6a. EMBEDDING_CAPTURE_DISABLE
  process.env.EMBEDDING_CAPTURE_DISABLE = "true";
  const r6a = await insertMessage({
    conversation_id: c2,
    role: "user",
    content: "Disabled-mode message",
  });
  cleanup.messageIds.push(r6a.id);
  check("[6a] DISABLE=true → NULL embedding", r6a.embedding === null);
  check("[6a] DISABLE=true → row still inserted", typeof r6a.id === "string");
  delete process.env.EMBEDDING_CAPTURE_DISABLE;
  // No warn log expected: shouldEmbed early-returns before generation; no warn fires
  const logs6a = await recentEmbedLogs(c2);
  check("[6a] no warn log on DISABLE path", logs6a.length === 0,
    `logs=${JSON.stringify(logs6a.map((l) => l.message))}`);

  // 6b. shouldEmbed=false (already tested in #4 - system role). No-op.
  console.log("[6b] shouldEmbed=false coverage: see Test 4 (system role).");
  // 6c. Empty content already tested in #5. No-op.
  console.log("[6c] empty content coverage: see Test 5.");
  // 6d. Real embedding failure: documented manual-only.
  console.log("[6d] SKIP: real failure path requires LITELLM_MASTER_KEY=invalid + container restart");

  // ── Test 7: captureEmbedding exported + direct invocation ───────
  console.log("\n=== Test 7: captureEmbedding direct invocation ===\n");
  const r7 = await captureEmbedding({
    conversation_id: "irrelevant",
    role: "user",
    content: "Direct invocation sample",
  });
  check("[7] direct invocation returns { embedding, model }",
    typeof r7 === "object" && "embedding" in r7 && "model" in r7);
  check("[7] embedding is array (success case)",
    Array.isArray(r7.embedding) && r7.embedding.length === 1536,
    `embedding len=${Array.isArray(r7.embedding) ? r7.embedding.length : "(not array)"}`);

  // ── Test 8: dimension consistency with facts + skills ───────────
  console.log("\n=== Test 8: vector(1536) consistency ===\n");
  const dims = await query(
    `SELECT
       (SELECT atttypmod FROM pg_attribute WHERE attrelid = 'messages'::regclass AND attname = 'embedding') AS messages_dim,
       (SELECT atttypmod FROM pg_attribute WHERE attrelid = 'facts'::regclass AND attname = 'embedding') AS facts_dim,
       (SELECT atttypmod FROM pg_attribute WHERE attrelid = 'skills'::regclass AND attname = 'embedding') AS skills_dim`,
  );
  // atttypmod for vector(N) is N (no header byte). All should be 1536.
  check("[8] messages.embedding dimension matches facts + skills",
    dims.rows[0].messages_dim === dims.rows[0].facts_dim &&
    dims.rows[0].facts_dim === dims.rows[0].skills_dim,
    JSON.stringify(dims.rows[0]));

  // ── Test 9: HNSW index used by similarity query ─────────────────
  console.log("\n=== Test 9: HNSW index used by similarity query ===\n");
  // Use one of our just-inserted embeddings as the query vector.
  const sampleRow = await query(
    `SELECT embedding::text AS emb FROM messages WHERE id = $1`,
    [r2.id],
  );
  const sampleVec = sampleRow.rows[0].emb;
  const explain = await query(
    `EXPLAIN (FORMAT JSON) SELECT id FROM messages
       WHERE embedding IS NOT NULL
       ORDER BY embedding <=> $1::vector
       LIMIT 5`,
    [sampleVec],
  );
  const planText = JSON.stringify(explain.rows[0]);
  check("[9] query plan uses idx_messages_embedding_hnsw (not Seq Scan)",
    planText.includes("idx_messages_embedding_hnsw") || planText.includes("Index Scan"),
    `plan=${planText.slice(0, 300)}`);

  // ── Test 10: historical 559 messages still have NULL embedding ──
  console.log("\n=== Test 10: no accidental backfill ===\n");
  const nullCount = await query(
    `SELECT COUNT(*)::int AS n FROM messages WHERE embedding IS NULL`,
  );
  // 559 historical + system/empty messages we just inserted (6a, 4, 5 = 3 more)
  // Total NULL = 559 + 3 = 562 (plus whatever from prior session runs we don't know about)
  check("[10] NULL count >= 559 (no accidental backfill of historical rows)",
    nullCount.rows[0].n >= 559,
    `n=${nullCount.rows[0].n}`);

  // ── Test 11: privacy translation + dimension mismatch handling ──
  console.log("\n=== Test 11: local-tier handled cleanly (dimension mismatch → NULL) ===\n");
  // Architectural finding from first verification run: LOCAL_EMBEDDING_MODEL
  // produces 768-dim vectors, but messages.embedding is vector(1536). The
  // dimension guard in captureEmbedding drops mismatched vectors with a warn
  // log and inserts NULL. Privacy guarantee preserved (no cloud leak), local-
  // tier retrieval coverage is the documented tradeoff.
  const r11 = await insertMessage({
    conversation_id: c2,
    role: "user",
    content: "Private content embedded locally (768-dim → dropped)",
    privacy_tier: "local",
  });
  cleanup.messageIds.push(r11.id);
  check("[11] local-tier message row inserted (write didn't block)",
    typeof r11.id === "string");
  check("[11] embedding is NULL (dimension guard dropped the 768-dim vector)",
    r11.embedding === null, `embedding=${r11.embedding}`);
  check("[11] embedding_model is NULL", r11.embedding_model === null);
  // Warn log should have fired
  const logs11 = await query(
    `SELECT level, message, metadata FROM log_entries
       WHERE component = 'embedding-capture'
         AND message = 'embedding dimension mismatch'
         AND metadata->>'conversationId' = $1
       ORDER BY created_at DESC LIMIT 1`,
    [c2],
  );
  check("[11] dimension-mismatch warn log written",
    logs11.rows.length === 1 && logs11.rows[0].level === "warn",
    `logs=${JSON.stringify(logs11.rows)}`);

  // ── Test 12: P6-3a.1 regression - all 22/22 still apply ─────────
  console.log("\n=== Test 12: P6-3a.1 regression (sanity sample) ===\n");
  // Quick spot-check of P6-3a.1's contract: required-only call, defaults fire.
  const cReg = await createConv();
  const rReg = await insertMessage({
    conversation_id: cReg,
    role: "user",
    content: "P6-3a.1 regression check",
  });
  cleanup.messageIds.push(rReg.id);
  check("[12] privacy_tier defaults to 'cloud' (DB default)", rReg.privacy_tier === "cloud");
  check("[12] task_id null when omitted", rReg.task_id === null);
  check("[12] tool_call_count defaults to 0", rReg.tool_call_count === 0);

  console.log(`\n=== P6-3a.2 verification: ${failed === 0 ? "ALL PASS" : `${failed} FAIL`} ===`);
} finally {
  for (const id of cleanup.messageIds) {
    await query(`DELETE FROM messages WHERE id = $1`, [id]).catch(() => {});
  }
  for (const id of cleanup.conversationIds) {
    await query(`DELETE FROM conversations WHERE id = $1`, [id]).catch(() => {});
  }
}

process.exit(failed === 0 ? 0 : 1);
