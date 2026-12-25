/**
 * Phase 2 synthetic load test for KAIROS detector 3 (litellm-error-spike).
 *
 * Four scenarios from the original prompt:
 *
 *   A. Steady low (~2%)              - expected: NO alert (2% < 20%)
 *   B. Steady moderate (~10%)        - expected: NO alert (10% < 20%)
 *   C. Spike (last 15min jump)       - expected: ALERT, severity=warn
 *   D. Sustained elevated (~25%)     - expected: ALERT, severity=warn
 *
 * Each scenario uses a unique model_name prefixed `kairos-spike-test-`
 * so cleanup is exhaustive via the prefix delete in finally.
 *
 * Run inside the API container. Source of truth lives at
 * scripts/kairos/synthetic-spike-test.mjs in the repo; the verification
 * driver copies it to /app before invoking node.
 *
 * Locked defaults (do not adjust in this PR):
 *   WINDOW_MINUTES = 60
 *   MIN_CALLS = 5
 *   ERROR_RATE_THRESHOLD = 20  (warn)
 *   critical at 50%
 *
 * If actual ≠ expected for any scenario, record the deviation in the
 * results table and surface it under the existing
 *   `// TODO(brain): tune volume thresholds`
 * anchor in litellmErrorSpike.ts. Do NOT change the constants here.
 */

import { query } from "./dist/lib/db.js";
import { evaluateOnceForTest } from "./dist/lib/kairos/scheduler.js";

const TS = Date.now();

const scenarios = [
  {
    name: "A. Steady low (~2%)",
    model: `kairos-spike-test-A-${TS}`,
    successCount: 50,
    errorCount: 1,
    spreadMinutes: 60,
    expected: { alert: false, severity: null, rateLow: 1, rateHigh: 3 },
  },
  {
    name: "B. Steady moderate (~10%)",
    model: `kairos-spike-test-B-${TS}`,
    successCount: 27,
    errorCount: 3,
    spreadMinutes: 60,
    expected: { alert: false, severity: null, rateLow: 9, rateHigh: 11 },
  },
  {
    name: "C. Spike (last 15min)",
    model: `kairos-spike-test-C-${TS}`,
    // 0-45min ago: 10 calls / 0 errors (the "before" half-hour-and-a-bit)
    // 0-15min ago: 20 calls / 7 errors (the spike sub-window, 35% in-window)
    // Aggregate over 60min: 30 calls / 7 errors = 23.3%
    successCount: 23, // 10 early + 13 recent
    errorCount: 7,    // all in the recent 15-min sub-window
    spreadMinutes: 60,
    customLayout: "spike",
    expected: { alert: true, severity: "warn", rateLow: 22, rateHigh: 24 },
  },
  {
    name: "D. Sustained elevated (~25%)",
    model: `kairos-spike-test-D-${TS}`,
    successCount: 30,
    errorCount: 10,
    spreadMinutes: 60,
    expected: { alert: true, severity: "warn", rateLow: 24, rateHigh: 26 },
  },
];

const cleanup = { models: scenarios.map((s) => s.model) };

async function bypassCadence() {
  await query(
    `INSERT INTO kairos_detector_state (detector_id, last_evaluated_at, last_outcome)
          VALUES ('litellm-error-spike', NOW() - INTERVAL '5 minutes', 'ok')
      ON CONFLICT (detector_id) DO UPDATE
         SET last_evaluated_at = NOW() - INTERVAL '5 minutes', last_outcome = 'ok'`,
  );
}

async function insertCalls(model, status, count, minMinutesAgo, maxMinutesAgo) {
  if (count === 0) return;
  const span = maxMinutesAgo - minMinutesAgo;
  for (let i = 0; i < count; i++) {
    const minutesAgo = minMinutesAgo + (count > 1 ? (i * span) / (count - 1) : span / 2);
    if (status === "success") {
      await query(
        `INSERT INTO cost_log (model_name, model_provider, input_tokens, output_tokens, cost_usd, latency_ms, context, status, created_at)
          VALUES ($1, 'test', 10, 5, 0.001, 100, 'phase2-synthetic', 'success', NOW() - ($2 || ' minutes')::interval)`,
        [model, minutesAgo.toFixed(2)],
      );
    } else {
      await query(
        `INSERT INTO cost_log (model_name, model_provider, input_tokens, output_tokens, cost_usd, latency_ms, context, status, error_class, error_message, created_at)
          VALUES ($1, 'test', 0, 0, 0, 250, 'phase2-synthetic', 'error', 'Error', $2, NOW() - ($3 || ' minutes')::interval)`,
        [model, `synthetic phase2 error #${i + 1} for ${model}`, minutesAgo.toFixed(2)],
      );
    }
  }
}

async function buildScenario(s) {
  if (s.customLayout === "spike") {
    // 10 success rows spread across 30-50min ago (the calm "before")
    await insertCalls(s.model, "success", 10, 30, 50);
    // 13 success + 7 error rows in the last 15min (the spike)
    await insertCalls(s.model, "success", 13, 1, 14);
    await insertCalls(s.model, "error", 7, 1, 14);
  } else {
    // Even spread across the window
    await insertCalls(s.model, "success", s.successCount, 1, s.spreadMinutes - 1);
    await insertCalls(s.model, "error", s.errorCount, 1, s.spreadMinutes - 1);
  }
}

async function readAlert(model) {
  const dedupeKey = `litellm-error-spike:${model}`;
  const r = await query(
    `SELECT id, severity, title, body, context, occurrence_count
       FROM alerts
      WHERE detector_id = 'litellm-error-spike'
        AND dedupe_key = $1
        AND resolved_at IS NULL`,
    [dedupeKey],
  );
  return r.rows[0] ?? null;
}

const results = [];
let failed = 0;

try {
  console.log(`[Phase 2 synthetic load test] TS=${TS}\n`);
  for (const s of scenarios) {
    console.log(`--- ${s.name} (${s.model}) ---`);
    await buildScenario(s);
    await bypassCadence();
    await evaluateOnceForTest();
    const alert = await readAlert(s.model);
    const actualRate = alert?.context?.errorRate;
    const computed = (s.errorCount / (s.successCount + s.errorCount)) * 100;

    let pass = true;
    let why = "";
    if (s.expected.alert) {
      if (!alert) { pass = false; why = "expected alert, got none"; }
      else {
        if (alert.severity !== s.expected.severity) {
          pass = false;
          why = `severity ${alert.severity} != ${s.expected.severity}`;
        }
        const rateNum = Number(actualRate);
        if (rateNum < s.expected.rateLow || rateNum > s.expected.rateHigh) {
          pass = false;
          why = `rate ${rateNum} outside [${s.expected.rateLow}, ${s.expected.rateHigh}]`;
        }
      }
    } else {
      if (alert) { pass = false; why = `expected no alert, got severity=${alert.severity}, rate=${actualRate}`; }
    }
    if (!pass) failed++;

    console.log(`  computed rate: ${computed.toFixed(2)}%`);
    console.log(`  expected: alert=${s.expected.alert}${s.expected.severity ? ", severity=" + s.expected.severity : ""}, rate in [${s.expected.rateLow}, ${s.expected.rateHigh}]%`);
    console.log(`  actual:   alert=${alert != null}${alert ? ", severity=" + alert.severity + ", rate=" + actualRate + "%" : ""}`);
    console.log(`  ${pass ? "✓ PASS" : "✗ FAIL - " + why}`);
    if (alert) {
      console.log(`  alert payload:`);
      console.log(`    title: ${alert.title}`);
      console.log(`    body: ${alert.body?.slice(0, 200)}${(alert.body?.length ?? 0) > 200 ? "…" : ""}`);
      console.log(`    context: errorRate=${alert.context?.errorRate}, errorCount=${alert.context?.errorCount}, totalCalls=${alert.context?.totalCalls}, sampleErrors.length=${alert.context?.sampleErrors?.length ?? 0}`);
    }
    console.log("");

    results.push({
      scenario: s.name,
      computed_rate: computed.toFixed(2) + "%",
      expected_alert: s.expected.alert,
      expected_severity: s.expected.severity ?? "-",
      actual_alert: alert != null,
      actual_severity: alert?.severity ?? "-",
      actual_rate: actualRate ? actualRate + "%" : "-",
      pass: pass ? "✓" : "✗",
      note: pass ? "" : why,
    });
  }

  // Emit summary table
  console.log("=== Phase 2 Results Table ===\n");
  console.log("| Scenario | Computed rate | Expected alert | Expected severity | Actual alert | Actual severity | Actual rate | Pass | Note |");
  console.log("|---|---|---|---|---|---|---|---|---|");
  for (const r of results) {
    console.log(`| ${r.scenario} | ${r.computed_rate} | ${r.expected_alert} | ${r.expected_severity} | ${r.actual_alert} | ${r.actual_severity} | ${r.actual_rate} | ${r.pass} | ${r.note} |`);
  }
  console.log(`\n=== ${failed === 0 ? "ALL SCENARIOS PASS" : `FAILED ${failed}`} ===`);
} catch (err) {
  console.error("\nVERIFICATION ERROR:", err?.message ?? err);
  failed++;
} finally {
  console.log("\n[cleanup - runs even on test failure]");
  for (const m of cleanup.models) {
    await query(`DELETE FROM alerts WHERE detector_id = 'litellm-error-spike' AND dedupe_key = $1`, [`litellm-error-spike:${m}`]);
    await query(`DELETE FROM cost_log WHERE model_name = $1`, [m]);
  }
  console.log(`  cleaned up ${cleanup.models.length} synthetic models + their alerts`);
}

process.exit(failed === 0 ? 0 : 1);
