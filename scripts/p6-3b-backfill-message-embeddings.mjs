// P6-3b backfill: populate embedding / embedding_local on historical messages.
//
// Runs INSIDE the sandcastles-api container so it shares the api's dist build,
// embedding helper, db pool, and routing config. Operator runs via:
//
//   docker compose cp scripts/p6-3b-backfill-message-embeddings.mjs sandcastles-api:/app/
//   docker compose exec sandcastles-api node /app/p6-3b-backfill-message-embeddings.mjs [--dry-run] [--limit N]
//
// Calls captureEmbedding (from dist/lib/messages.js) for each NULL-everywhere
// row - reuses shouldEmbed + timeout + dispatchByDimension + warn-log behavior
// from P6-3a.2/.3. Result drives an UPDATE for whichever column pair was
// populated. Rows with unknown dimensions or where shouldEmbed=false are
// skipped silently (captureEmbedding logs the warn separately).
//
// CLI flags:
//   --dry-run    SELECT + simulate but no UPDATEs
//   --limit N    only process the oldest N candidates (default: no cap)
//   --quiet      suppress per-row log; print summary only

import { query } from "./dist/lib/db.js";
import { captureEmbedding } from "./dist/lib/messages.js";

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const QUIET = args.includes("--quiet");
const limitFlagIdx = args.indexOf("--limit");
const LIMIT = limitFlagIdx >= 0 ? parseInt(args[limitFlagIdx + 1] ?? "0", 10) : 0;

const log = (...a) => { if (!QUIET) console.log(...a); };

async function main() {
  console.log(`[backfill] start - dry-run=${DRY_RUN} limit=${LIMIT || "none"}`);

  const candidatesSql = `
    SELECT id, conversation_id, role, content, privacy_tier
    FROM messages
    WHERE embedding IS NULL
      AND embedding_local IS NULL
      AND role IN ('user', 'assistant')
      AND LENGTH(TRIM(content)) > 0
    ORDER BY created_at ASC
    ${LIMIT > 0 ? `LIMIT ${LIMIT}` : ""}
  `;
  const candidates = await query(candidatesSql);

  console.log(`[backfill] ${candidates.rows.length} candidate row(s) to process`);

  let cloudPopulated = 0;
  let localPopulated = 0;
  let skipped = 0;
  let errored = 0;
  let dryRunWould = 0;

  for (let i = 0; i < candidates.rows.length; i++) {
    const row = candidates.rows[i];
    try {
      const capture = await captureEmbedding({
        conversation_id: row.conversation_id,
        role: row.role,
        content: row.content,
        privacy_tier: row.privacy_tier,
      });

      const hasCloud = capture.embedding !== null;
      const hasLocal = capture.embedding_local !== null;

      if (!hasCloud && !hasLocal) {
        skipped++;
        if ((i + 1) % 25 === 0) log(`[backfill]   …${i + 1}/${candidates.rows.length}`);
        continue;
      }

      if (DRY_RUN) {
        dryRunWould++;
        log(`[backfill]   [dry-run] would UPDATE ${row.id}: cloud=${hasCloud} local=${hasLocal}`);
        continue;
      }

      const sets = [];
      const params = [];
      if (hasCloud) {
        params.push(`[${capture.embedding.join(",")}]`);
        sets.push(`embedding = $${params.length}::vector`);
        params.push(capture.embedding_model);
        sets.push(`embedding_model = $${params.length}`);
        cloudPopulated++;
      }
      if (hasLocal) {
        params.push(`[${capture.embedding_local.join(",")}]`);
        sets.push(`embedding_local = $${params.length}::vector`);
        params.push(capture.embedding_local_model);
        sets.push(`embedding_local_model = $${params.length}`);
        localPopulated++;
      }
      params.push(row.id);
      await query(`UPDATE messages SET ${sets.join(", ")} WHERE id = $${params.length}`, params);

      if ((i + 1) % 25 === 0) log(`[backfill]   …${i + 1}/${candidates.rows.length}`);
    } catch (err) {
      errored++;
      console.error(`[backfill]   ERROR id=${row.id}: ${err instanceof Error ? err.message : err}`);
    }
  }

  console.log("");
  console.log("[backfill] === summary ===");
  console.log(`[backfill] processed:        ${candidates.rows.length}`);
  console.log(`[backfill] cloud populated:  ${cloudPopulated}`);
  console.log(`[backfill] local populated:  ${localPopulated}`);
  console.log(`[backfill] skipped (no dim): ${skipped}`);
  console.log(`[backfill] errored:          ${errored}`);
  if (DRY_RUN) console.log(`[backfill] dry-run would UPDATE: ${dryRunWould}`);

  const remaining = await query(`
    SELECT COUNT(*)::int AS n FROM messages
    WHERE embedding IS NULL
      AND embedding_local IS NULL
      AND role IN ('user', 'assistant')
      AND LENGTH(TRIM(content)) > 0
  `);
  console.log(`[backfill] remaining NULL-everywhere embeddable rows: ${remaining.rows[0].n}`);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error("[backfill] FATAL:", err);
    process.exit(1);
  },
);
