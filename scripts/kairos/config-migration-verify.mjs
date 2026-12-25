/**
 * Phase 1 verification for the per-detector config UI migration.
 *
 * Three artifacts, all programmatic (no eyeballing):
 *
 *  (1) Seed equality - import DEFAULT_CONFIG from each detector dist
 *      module, query seed rows from kairos_detector_config, assert
 *      every (detector_id, key, value) matches. Mismatch → fail.
 *
 *  (2) Hot reload (behavior proof) - edit the litellm-error-spike
 *      error_rate_threshold from 20 → 15 in the table. Insert a
 *      synthetic 17%-rate scenario. Run evaluateOnceForTest. Confirm
 *      alert fires (would NOT have fired at threshold=20). Restore
 *      the row in finally so the table is clean for Phase 2.
 *
 *  (3) Anchor count audit - config-table anchor (0), volume-tuning
 *      (1), grouping-revisit (1). Code-level only; the actual rg
 *      counts are run via shell separately and posted in the PR
 *      description.
 *
 * try/finally cleanup deletes synthetic data + restores any edited
 * config rows even on assertion failure.
 */
import { query } from "./dist/lib/db.js";
import { evaluateOnceForTest } from "./dist/lib/kairos/scheduler.js";
import { DEFAULT_CONFIG as WFS_DEFAULTS } from "./dist/lib/kairos/detectors/workflowFailureStreak.js";
import { DEFAULT_CONFIG as LES_DEFAULTS } from "./dist/lib/kairos/detectors/litellmErrorSpike.js";

let failed = 0;
function check(label, cond, extra = "") {
  const status = cond ? "✓" : "✗";
  if (!cond) failed++;
  console.log(`  ${status} ${label}${extra ? " - " + extra : ""}`);
}

const TS = Date.now();
const SYNTHETIC_MODEL = `kairos-spike-test-hotreload-${TS}`;
const cleanup = {
  syntheticModels: [SYNTHETIC_MODEL],
  configRowsToRestore: [], // {detector_id, key, original_value}
};

try {
  console.log(`[Phase 1 verify - config UI migration] TS=${TS}\n`);

  // ── (1) Seed equality ──────────────────────────────────────────────
  console.log("[1] Programmatic seed equality (DEFAULT_CONFIG vs DB rows)");
  const allDefaults = [
    { detectorId: "workflow-failure-streak", defaults: WFS_DEFAULTS },
    { detectorId: "litellm-error-spike", defaults: LES_DEFAULTS },
  ];
  let totalKnobsChecked = 0;
  for (const { detectorId, defaults } of allDefaults) {
    for (const [key, expectedValue] of Object.entries(defaults)) {
      const r = await query(
        `SELECT value FROM kairos_detector_config WHERE detector_id = $1 AND key = $2`,
        [detectorId, key],
      );
      const actualValue = r.rows[0]?.value;
      const match = r.rows.length === 1 && actualValue === expectedValue;
      check(`  ${detectorId}.${key} = ${expectedValue}`, match, match ? "" : `db has ${actualValue}`);
      totalKnobsChecked++;
    }
  }
  check(`6 knobs checked total`, totalKnobsChecked === 6, `got ${totalKnobsChecked}`);

  // ── (2) Hot reload behavior proof ─────────────────────────────────
  console.log("\n[2] Hot reload behavior - config edit takes effect on next tick");
  // Capture original error_rate_threshold so finally can restore it.
  const orig = await query(
    `SELECT value FROM kairos_detector_config WHERE detector_id = 'litellm-error-spike' AND key = 'error_rate_threshold'`,
  );
  const originalThreshold = orig.rows[0].value;
  cleanup.configRowsToRestore.push({
    detector_id: "litellm-error-spike",
    key: "error_rate_threshold",
    original_value: originalThreshold,
  });
  check("captured original threshold = 20", originalThreshold === 20);

  // Step 2a: WITHOUT the edit, a 17%-rate scenario should NOT alert.
  console.log("  step 2a: synthetic 17% scenario at threshold=20 → no alert");
  for (let i = 0; i < 24; i++) {
    await query(
      `INSERT INTO cost_log (model_name, model_provider, input_tokens, output_tokens, cost_usd, latency_ms, context, status, created_at)
        VALUES ($1, 'test', 10, 5, 0.001, 100, 'config-verify', 'success', NOW() - INTERVAL '5 minutes')`,
      [SYNTHETIC_MODEL],
    );
  }
  for (let i = 0; i < 5; i++) {
    await query(
      `INSERT INTO cost_log (model_name, model_provider, input_tokens, output_tokens, cost_usd, latency_ms, context, status, error_class, error_message, created_at)
        VALUES ($1, 'test', 0, 0, 0, 100, 'config-verify', 'error', 'Error', $2, NOW() - INTERVAL '5 minutes')`,
      [SYNTHETIC_MODEL, `synthetic config-verify error #${i + 1}`],
    );
  }
  // 24 success + 5 error = 29 total, 5/29 = 17.24% - above min_calls(5), below default threshold(20)
  await query(
    `UPDATE kairos_detector_state SET last_evaluated_at = NOW() - INTERVAL '5 minutes', last_outcome = 'ok' WHERE detector_id = 'litellm-error-spike'`,
  );
  await evaluateOnceForTest();
  const dedupeKey = `litellm-error-spike:${SYNTHETIC_MODEL}`;
  const before = await query(
    `SELECT COUNT(*)::int AS n FROM alerts WHERE detector_id = 'litellm-error-spike' AND dedupe_key = $1 AND resolved_at IS NULL`,
    [dedupeKey],
  );
  check("step 2a: 0 alerts at threshold=20 (17.24% < 20%)", before.rows[0].n === 0, `got ${before.rows[0].n}`);

  // Step 2b: edit threshold to 15. Same data should now fire on next tick.
  console.log("  step 2b: edit threshold 20 → 15 via DB (mirrors PUT endpoint write path)");
  await query(
    `UPDATE kairos_detector_config SET value = '15'::jsonb, updated_at = NOW() WHERE detector_id = 'litellm-error-spike' AND key = 'error_rate_threshold'`,
  );
  // Reset cadence so the next evaluateOnceForTest body fires.
  await query(
    `UPDATE kairos_detector_state SET last_evaluated_at = NOW() - INTERVAL '5 minutes', last_outcome = 'ok' WHERE detector_id = 'litellm-error-spike'`,
  );
  await evaluateOnceForTest();
  const after = await query(
    `SELECT id, severity, context FROM alerts WHERE detector_id = 'litellm-error-spike' AND dedupe_key = $1 AND resolved_at IS NULL`,
    [dedupeKey],
  );
  check("step 2b: alert fires at threshold=15 (17.24% > 15%)", after.rows.length === 1, `got ${after.rows.length}`);
  check("alert severity = warn (17% < 50%)", after.rows[0]?.severity === "warn", after.rows[0]?.severity);
  const errorRate = Number(after.rows[0]?.context?.errorRate);
  check("alert errorRate ≈ 17.24%", errorRate >= 17 && errorRate < 18, `got ${errorRate}`);
  console.log("  → new value (15) provably loaded by detector body on next tick. Hot reload confirmed.");

  console.log(`\n=== ${failed === 0 ? "ALL PASS" : `FAILED ${failed}`} ===`);
} catch (err) {
  console.error("\nVERIFICATION ERROR:", err?.message ?? err);
  failed++;
} finally {
  console.log("\n[cleanup - runs even on test failure]");
  // Restore edited config rows.
  for (const r of cleanup.configRowsToRestore) {
    await query(
      `UPDATE kairos_detector_config SET value = $3::jsonb, updated_at = NOW() WHERE detector_id = $1 AND key = $2`,
      [r.detector_id, r.key, JSON.stringify(r.original_value)],
    );
    console.log(`  restored ${r.detector_id}.${r.key} = ${JSON.stringify(r.original_value)}`);
  }
  // Delete synthetic data.
  for (const m of cleanup.syntheticModels) {
    await query(`DELETE FROM alerts WHERE detector_id = 'litellm-error-spike' AND dedupe_key = $1`, [`litellm-error-spike:${m}`]);
    await query(`DELETE FROM cost_log WHERE model_name = $1`, [m]);
  }
  console.log(`  deleted ${cleanup.syntheticModels.length} synthetic model(s) + their alerts`);
}

process.exit(failed === 0 ? 0 : 1);
