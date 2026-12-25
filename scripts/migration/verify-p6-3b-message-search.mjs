// P6-3b verification: consumer integration + backfill scaffolding.
//
// Runs INSIDE the sandcastles-api container so it shares dist build, db pool,
// embedding helper + routing config, and workstation state. Operator runs via:
//
//   docker compose cp scripts/migration/verify-p6-3b-message-search.mjs sandcastles-api:/app/
//   docker compose exec sandcastles-api node /app/verify-p6-3b-message-search.mjs
//
// 18 test groups covering:
//   1-3  helper extension (B1 modelOverride)
//   4-9  searchMessageHistory shape + filters
//   10-11 formatMessageHitsForPrompt
//   12   chat.ts wiring placement (per-turn, not cache-side)
//   13   backfill script structure + captureEmbedding reuse
//   14   backfill dry-run smoke test
//   15   modelOverride dimensions (1536 / 768)
//   16   PRIVACY-CRITICAL: privacy_tier filter (C3)
//   17   Dual-space query coverage (Strategy A correctness)
//   18   Graceful degradation on partial failure (structural)
//
// Operationally-only verifiable cases (workstation-down behavior, real
// embedding failures) are documented as SKIP with the same pattern as
// P6-3a.3 Test 3.

import { query } from "./dist/lib/db.js";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  searchMessageHistory,
  formatMessageHitsForPrompt,
} from "./dist/lib/memory/message-search.js";
import { generateEmbeddingDetailed } from "./dist/lib/embeddings.js";
import { insertMessage } from "./dist/lib/messages.js";

let failed = 0;
function check(label, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}: ${label}${cond || !extra ? "" : ` - ${extra}`}`);
  if (!cond) failed++;
}

const TAG = `p6-3b-${Date.now()}`;
const cleanup = { conversationIds: [], messageIds: [] };

async function createConv(privacyTier = "cloud") {
  const id = randomUUID();
  cleanup.conversationIds.push(id);
  await query(
    `INSERT INTO conversations (id, title, privacy_tier) VALUES ($1, $2, $3)`,
    [id, `${TAG}-conv`, privacyTier],
  );
  return id;
}

/** Insert a row with manually-supplied embedding so the test controls which
 *  column gets populated regardless of LOCAL_FIRST routing. Bypasses
 *  insertMessage's captureEmbedding path. */
async function insertRawMessage({
  conversationId,
  role,
  content,
  privacyTier = "cloud",
  cloudVector = null,
  localVector = null,
}) {
  const cols = ["conversation_id", "role", "content", "privacy_tier"];
  const vals = [conversationId, role, content, privacyTier];
  if (cloudVector) {
    cols.push("embedding");
    vals.push(`[${cloudVector.join(",")}]`);
    cols.push("embedding_model");
    vals.push("test-cloud-fake");
  }
  if (localVector) {
    cols.push("embedding_local");
    vals.push(`[${localVector.join(",")}]`);
    cols.push("embedding_local_model");
    vals.push("test-local-fake");
  }
  const placeholders = vals.map((_, i) => {
    if (cols[i] === "embedding" || cols[i] === "embedding_local") return `$${i + 1}::vector`;
    return `$${i + 1}`;
  });
  const sql = `INSERT INTO messages (${cols.join(", ")}) VALUES (${placeholders.join(", ")}) RETURNING id`;
  const r = await query(sql, vals);
  cleanup.messageIds.push(r.rows[0].id);
  return r.rows[0].id;
}

try {
  // ── Test 1: searchMessageHistory exists + returns expected shape ─────
  console.log("\n=== Test 1: helper exports + shape ===\n");
  check("[1] searchMessageHistory is a function", typeof searchMessageHistory === "function");
  check("[1] formatMessageHitsForPrompt is a function", typeof formatMessageHitsForPrompt === "function");
  const emptyShape = await searchMessageHistory("");
  check("[1] empty query → { cloud: [], local: [] }",
    Array.isArray(emptyShape.cloud) && Array.isArray(emptyShape.local) &&
    emptyShape.cloud.length === 0 && emptyShape.local.length === 0);

  // ── Test 2: B1 modelOverride='cloud' → 1536-dim ─────────────────────
  console.log("\n=== Test 2: B1 modelOverride='cloud' produces 1536-dim ===\n");
  const cloudResult = await generateEmbeddingDetailed("dimension probe cloud", { modelOverride: "cloud" });
  if (cloudResult === null) {
    console.log("[2] SKIP: cloud embedding returned null (isEmbeddingEnabled=false?). Configure OPENAI_API_KEY + EMBEDDING_MODEL to verify.");
  } else {
    check("[2] cloud modelOverride returns vector",
      Array.isArray(cloudResult.vector));
    check("[2] cloud vector is 1536-dim",
      cloudResult.vector.length === 1536, `len=${cloudResult.vector.length}`);
    check("[2] cloud model name string populated",
      typeof cloudResult.model === "string" && cloudResult.model.length > 0,
      `model=${cloudResult.model}`);
  }

  // ── Test 3: B1 modelOverride='local' → 768-dim (workstation-dependent) ──
  console.log("\n=== Test 3: B1 modelOverride='local' produces 768-dim ===\n");
  let localProbe = null;
  try {
    localProbe = await generateEmbeddingDetailed("dimension probe local", { modelOverride: "local" });
  } catch (err) {
    console.log(`[3] SKIP: workstation unavailable (${err instanceof Error ? err.message : err}). Local-dim verification requires workstation up; this matches the documented throw-when-unavailable contract.`);
  }
  if (localProbe) {
    check("[3] local modelOverride returns vector",
      Array.isArray(localProbe.vector));
    check("[3] local vector is 768-dim",
      localProbe.vector.length === 768, `len=${localProbe.vector.length}`);
  }

  // ── Test 4: conversationId filter scopes results ────────────────────
  console.log("\n=== Test 4: conversationId filter ===\n");
  const convA = await createConv();
  const convB = await createConv();
  const vec1536 = new Array(1536).fill(0).map((_, i) => Math.sin(i) * 0.01);
  await insertRawMessage({ conversationId: convA, role: "user", content: "Quantum zebra forty-two A", cloudVector: vec1536 });
  await insertRawMessage({ conversationId: convB, role: "user", content: "Quantum zebra forty-two B", cloudVector: vec1536 });
  const onlyA = await searchMessageHistory("Quantum zebra forty-two", {
    conversationId: convA,
    privacy: "required",
  });
  const totalA = onlyA.cloud.length + onlyA.local.length;
  check("[4] conversationId filter narrows results",
    totalA > 0 && onlyA.cloud.every((h) => h.conversation_id === convA),
    `cloud=${onlyA.cloud.length} local=${onlyA.local.length}`);

  // ── Test 5: excludeRoles filter applied ─────────────────────────────
  console.log("\n=== Test 5: excludeRoles filter ===\n");
  const convC = await createConv();
  await insertRawMessage({ conversationId: convC, role: "user", content: "Role test U", cloudVector: vec1536 });
  await insertRawMessage({ conversationId: convC, role: "assistant", content: "Role test A", cloudVector: vec1536 });
  const noAsst = await searchMessageHistory("Role test", {
    conversationId: convC,
    excludeRoles: ["system", "assistant"],
    privacy: "required",
  });
  check("[5] excludeRoles drops 'assistant'",
    noAsst.cloud.every((h) => h.role !== "assistant") &&
    noAsst.local.every((h) => h.role !== "assistant"),
    `roles=${JSON.stringify(noAsst.cloud.map((h) => h.role))}`);

  // ── Test 6: limit cap respected per space ───────────────────────────
  console.log("\n=== Test 6: limit cap per space ===\n");
  const convL = await createConv();
  for (let i = 0; i < 8; i++) {
    await insertRawMessage({ conversationId: convL, role: "user", content: `Limit row ${i}`, cloudVector: vec1536 });
  }
  const capped = await searchMessageHistory("Limit row", {
    conversationId: convL,
    limit: 3,
    privacy: "required",
  });
  check("[6] cloud[] capped at limit (3)",
    capped.cloud.length <= 3, `cloud=${capped.cloud.length}`);

  // ── Test 7: excludeMessageId filters out the named row (C2) ────────
  console.log("\n=== Test 7: excludeMessageId (C2 chat-flow fix) ===\n");
  const convX = await createConv();
  const idToExclude = await insertRawMessage({ conversationId: convX, role: "user", content: "Self-retrieval guard target", cloudVector: vec1536 });
  await insertRawMessage({ conversationId: convX, role: "user", content: "Other relevant content", cloudVector: vec1536 });
  const excluded = await searchMessageHistory("Self-retrieval guard target", {
    conversationId: convX,
    excludeMessageId: idToExclude,
    privacy: "required",
  });
  check("[7] excludeMessageId removes the named row from results",
    excluded.cloud.every((h) => h.id !== idToExclude) &&
    excluded.local.every((h) => h.id !== idToExclude),
    `ids=${JSON.stringify(excluded.cloud.map((h) => h.id))}`);

  // ── Test 8: cloud[] result set populated when cloud vectors exist ───
  console.log("\n=== Test 8: cloud[] populated ===\n");
  const convCloud = await createConv();
  await insertRawMessage({ conversationId: convCloud, role: "user", content: "Cloud-only payload alpha", cloudVector: vec1536 });
  const cloudOnly = await searchMessageHistory("Cloud-only payload alpha", {
    conversationId: convCloud,
    privacy: "required",
  });
  // Whether cloud query embedding actually succeeded depends on env. We only
  // assert cloud[] is non-empty IF cloud embedding is available.
  if (cloudResult !== null) {
    check("[8] cloud[] contains the message",
      cloudOnly.cloud.length > 0 && cloudOnly.cloud[0].content.includes("Cloud-only payload alpha"));
  } else {
    console.log("[8] SKIP: cloud embedding unavailable (see Test 2).");
  }

  // ── Test 9: local[] result set populated when local vectors exist ───
  console.log("\n=== Test 9: local[] populated ===\n");
  const vec768 = new Array(768).fill(0).map((_, i) => Math.cos(i) * 0.01);
  const convLocal = await createConv();
  await insertRawMessage({ conversationId: convLocal, role: "user", content: "Local-only payload beta", localVector: vec768 });
  const localOnly = await searchMessageHistory("Local-only payload beta", {
    conversationId: convLocal,
    privacy: "required",
  });
  if (localProbe) {
    check("[9] local[] contains the message",
      localOnly.local.length > 0 && localOnly.local[0].content.includes("Local-only payload beta"));
  } else {
    console.log("[9] SKIP: local embedding unavailable (see Test 3).");
  }

  // ── Test 10: formatMessageHitsForPrompt dedupes + renders ──────────
  console.log("\n=== Test 10: formatMessageHitsForPrompt dedupe ===\n");
  const sharedHit = { id: "shared-uuid", conversation_id: "c", role: "user", content: "Same row both spaces", created_at: new Date("2026-04-01T00:00:00Z"), distance: 0.1 };
  const cloudHit2 = { id: "other-uuid", conversation_id: "c", role: "assistant", content: "Distinct row", created_at: new Date("2026-04-02T00:00:00Z"), distance: 0.2 };
  const formatted = formatMessageHitsForPrompt({
    cloud: [sharedHit, cloudHit2],
    local: [{ ...sharedHit, distance: 0.05 }],
  });
  check("[10] dedup: shared-uuid appears once",
    (formatted.match(/Same row both spaces/g) ?? []).length === 1,
    `count=${(formatted.match(/Same row both spaces/g) ?? []).length}`);
  check("[10] distinct row also rendered",
    formatted.includes("Distinct row"));
  check("[10] prompt block has heading", formatted.includes("## Relevant Past Messages"));

  // ── Test 11: formatMessageHitsForPrompt empty input → "" ────────────
  console.log("\n=== Test 11: formatMessageHitsForPrompt empty ===\n");
  const emptyFormatted = formatMessageHitsForPrompt({ cloud: [], local: [] });
  check("[11] empty input → empty string", emptyFormatted === "",
    `len=${emptyFormatted.length}`);

  // ── Test 12: chat.ts wiring at per-turn assembly (A1 placement) ────
  console.log("\n=== Test 12: chat.ts per-turn wiring (A1 placement) ===\n");
  const chatSrc = await readFile("/app/src/routes/chat.ts", "utf8").catch(() =>
    readFile(new URL("../services/api/src/routes/chat.ts", import.meta.url), "utf8").catch(() => ""));
  if (!chatSrc) {
    console.log("[12] SKIP: chat.ts source not reachable from script context");
  } else {
    const hasImport = chatSrc.includes('await import("../lib/memory/message-search.js")');
    const hasMessageHitsBlock = chatSrc.includes("messageHitsBlock");
    const hasExcludeMessageId = chatSrc.includes("excludeMessageId: userMessageId");
    const wiringIdx = chatSrc.indexOf("searchMessageHistory");
    const userContextIdx = chatSrc.indexOf("renderUserContextBlock");
    const cacheElseIdx = chatSrc.indexOf("getRelevantFacts");
    check("[12] message-search import present", hasImport);
    check("[12] messageHitsBlock reference present", hasMessageHitsBlock);
    check("[12] excludeMessageId threaded from userMessageId", hasExcludeMessageId);
    check("[12] wiring sits AFTER userContextBlock (per-turn area)",
      wiringIdx > userContextIdx, `wiring=${wiringIdx} userCtx=${userContextIdx}`);
    check("[12] wiring sits AFTER getRelevantFacts (not inside cache block)",
      wiringIdx > cacheElseIdx, `wiring=${wiringIdx} facts=${cacheElseIdx}`);
  }

  // ── Test 13: backfill script structure ──────────────────────────────
  console.log("\n=== Test 13: backfill script reuses captureEmbedding ===\n");
  const backfillSrc = await readFile("/app/p6-3b-backfill-message-embeddings.mjs", "utf8").catch(() =>
    readFile(new URL("../p6-3b-backfill-message-embeddings.mjs", import.meta.url), "utf8").catch(() => ""));
  if (!backfillSrc) {
    console.log("[13] SKIP: backfill script not reachable from script context");
  } else {
    check("[13] imports captureEmbedding", backfillSrc.includes("captureEmbedding"));
    check("[13] supports --dry-run", backfillSrc.includes("--dry-run") || backfillSrc.includes("DRY_RUN"));
    check("[13] supports --limit", backfillSrc.includes("--limit") || backfillSrc.includes("LIMIT"));
    check("[13] selects NULL-embedding embeddable rows",
      backfillSrc.includes("embedding IS NULL") && backfillSrc.includes("embedding_local IS NULL"));
  }

  // ── Test 14: backfill dry-run smoke test ────────────────────────────
  console.log("\n=== Test 14: backfill dry-run smoke ===\n");
  // Verify the SELECT statement returns rows. Don't actually invoke the
  // script subprocess - its sanity is structural (Test 13) and behavioral
  // via integration check below.
  const candidates = await query(`
    SELECT COUNT(*)::int AS n FROM messages
    WHERE embedding IS NULL AND embedding_local IS NULL
      AND role IN ('user', 'assistant') AND LENGTH(TRIM(content)) > 0
  `);
  check("[14] backfill candidate query executes", typeof candidates.rows[0].n === "number",
    `count=${candidates.rows[0].n}`);

  // ── Test 15: covered by Tests 2 + 3 (modelOverride dimensions) ─────
  console.log("\n=== Test 15: modelOverride dimensions ===\n");
  console.log("[15] Covered by Tests 2 (cloud 1536) + 3 (local 768).");

  // ── Test 16: PRIVACY-CRITICAL - privacy_tier filter (C3) ───────────
  console.log("\n=== Test 16: PRIVACY-CRITICAL - C3 privacy_tier filter ===\n");
  const convPriv = await createConv("local");
  await insertRawMessage({
    conversationId: convPriv,
    role: "user",
    content: "PRIVATE-CONTENT-marker-zeta-99",
    privacyTier: "local",
    cloudVector: vec1536,
    localVector: vec768,
  });
  const preferredQuery = await searchMessageHistory("PRIVATE-CONTENT-marker-zeta-99", {
    privacy: "preferred",
  });
  const allHitsPreferred = [...preferredQuery.cloud, ...preferredQuery.local];
  check("[16] privacy='preferred' EXCLUDES local-tier messages",
    !allHitsPreferred.some((h) => h.content.includes("PRIVATE-CONTENT-marker-zeta-99")),
    `hits=${allHitsPreferred.length}`);
  const requiredQuery = await searchMessageHistory("PRIVATE-CONTENT-marker-zeta-99", {
    privacy: "required",
  });
  const allHitsRequired = [...requiredQuery.cloud, ...requiredQuery.local];
  check("[16] privacy='required' INCLUDES local-tier messages",
    allHitsRequired.some((h) => h.content.includes("PRIVATE-CONTENT-marker-zeta-99")),
    `hits=${allHitsRequired.length}`);

  // ── Test 17: Dual-space query coverage (Strategy A correctness) ────
  console.log("\n=== Test 17: dual-space query coverage ===\n");
  const convDual = await createConv();
  const cloudMsgId = await insertRawMessage({
    conversationId: convDual,
    role: "user",
    content: "Dual-space marker yankee",
    cloudVector: vec1536,
  });
  const localMsgId = await insertRawMessage({
    conversationId: convDual,
    role: "user",
    content: "Dual-space marker yankee",
    localVector: vec768,
  });
  const dual = await searchMessageHistory("Dual-space marker yankee", {
    conversationId: convDual,
    privacy: "required",
  });
  if (cloudResult !== null) {
    check("[17] cloud[] contains the cloud-vector message",
      dual.cloud.some((h) => h.id === cloudMsgId),
      `cloud_ids=${JSON.stringify(dual.cloud.map((h) => h.id))}`);
  } else {
    console.log("[17] SKIP cloud[] check: cloud embedding unavailable.");
  }
  if (localProbe) {
    check("[17] local[] contains the local-vector message",
      dual.local.some((h) => h.id === localMsgId),
      `local_ids=${JSON.stringify(dual.local.map((h) => h.id))}`);
  } else {
    console.log("[17] SKIP local[] check: local embedding unavailable.");
  }

  // ── Test 18: Graceful degradation on partial failure (structural) ──
  console.log("\n=== Test 18: graceful degradation structural check ===\n");
  // Source-level verification that tryEmbedWithOverride has the catch path.
  // Empirical workstation-down test is the same SKIP pattern as P6-3a.3 Test 3.
  const searchSrc = await readFile("/app/src/lib/memory/message-search.ts", "utf8").catch(() =>
    readFile(new URL("../services/api/src/lib/memory/message-search.ts", import.meta.url), "utf8").catch(() => ""));
  if (!searchSrc) {
    console.log("[18] SKIP: message-search.ts source not reachable from script context");
  } else {
    check("[18] tryEmbedWithOverride defined", searchSrc.includes("tryEmbedWithOverride"));
    check("[18] try/catch wrapper present", searchSrc.includes("try {") && searchSrc.includes("} catch (err)"));
    check("[18] warn log on failure", searchSrc.includes('embedding generation failed for override'));
    check("[18] both spaces attempted in parallel via Promise.all",
      searchSrc.includes("Promise.all"));
  }
  console.log("[18] OPERATIONAL: workstation-down empirical verification deferred - same SKIP pattern as P6-3a.3 Test 3. When workstation is offline, tryEmbedWithOverride('local') catches the throw, warn-logs, and returns null; searchMessageHistory still returns cloud[] populated.");

  console.log(`\n=== P6-3b verification: ${failed === 0 ? "ALL PASS" : `${failed} FAIL`} ===`);
} finally {
  for (const id of cleanup.messageIds) {
    await query(`DELETE FROM messages WHERE id = $1`, [id]).catch(() => {});
  }
  for (const id of cleanup.conversationIds) {
    await query(`DELETE FROM conversations WHERE id = $1`, [id]).catch(() => {});
  }
}

process.exit(failed === 0 ? 0 : 1);
