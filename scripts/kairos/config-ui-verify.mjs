/**
 * Phase 2 verification - UI-driven config endpoint contract.
 *
 * Runs inside the API container so it can (1) talk to the live HTTP
 * stack on localhost:3000 with the same auth a dashboard session uses
 * and (2) reach into the DB directly to confirm row state. The HTTP
 * write path here is identical to what KairosConfig.tsx hits - same
 * PUT/DELETE shape - so a pass means the UI's contract holds.
 *
 * Four artifacts:
 *
 *  (1) End-to-end hot reload - PUT error_rate_threshold 20 → 15, wait
 *      one tick (synthetic 17.24% scenario set up beforehand), confirm
 *      alert fires + log_entries shows the audit line. Restore via
 *      DELETE in finally.
 *
 *  (2) Validation rejection - one out-of-range probe per JS value
 *      type the UI might send (integer-out-of-range, float, boolean,
 *      string). Each must 400 with a useful error and leave the DB
 *      row unchanged.
 *
 *  (3) Reset-to-default round trip - PUT to set a non-default value,
 *      DELETE to reset, GET confirms row gone, next tick uses the
 *      const fallback (proven by the detector body picking up the
 *      original threshold).
 *
 *  (4) GET shape - only detectors with rows appear in the response;
 *      knobs grouped by detector_id; data_type present.
 *
 * try/finally cleanup deletes synthetic data + restores any edited
 * config rows even on assertion failure.
 */
import jwt from "jsonwebtoken";
import { query } from "./dist/lib/db.js";
import { evaluateOnceForTest } from "./dist/lib/kairos/scheduler.js";

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) { console.error("JWT_SECRET not in env"); process.exit(2); }
const TOKEN = jwt.sign({ user: "phase2-verify", iat: Math.floor(Date.now() / 1000) }, JWT_SECRET, { expiresIn: "10m" });
const BASE = "http://localhost:3000";

let failed = 0;
function check(label, cond, extra = "") {
  const status = cond ? "✓" : "✗";
  if (!cond) failed++;
  console.log(`  ${status} ${label}${extra ? " - " + extra : ""}`);
}

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${TOKEN}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* 204 etc. */ }
  return { status: res.status, body: json, raw: text };
}

const TS = Date.now();
const SYNTHETIC_MODEL = `kairos-spike-test-uihotreload-${TS}`;
const cleanup = {
  syntheticModels: [SYNTHETIC_MODEL],
  configRowsToRestore: [], // {detector_id, key, original_value}
};

try {
  console.log(`[Phase 2 verify - UI-driven config endpoints] TS=${TS}\n`);

  // ── (4) GET shape (cheapest first; sets baseline) ─────────────────
  console.log("[4] GET /v1/kairos/config - shape audit");
  const list = await api("GET", "/v1/kairos/config");
  check("GET 200", list.status === 200, `got ${list.status}`);
  const detectors = list.body?.detectors ?? [];
  check("returns 2 detectors (workflow-failure-streak + litellm-error-spike)", detectors.length === 2, `got ${detectors.length}`);
  const detIds = detectors.map((d) => d.detector_id).sort();
  check("detector_id list is correct", JSON.stringify(detIds) === JSON.stringify(["litellm-error-spike", "workflow-failure-streak"]), detIds.join(","));
  const wfs = detectors.find((d) => d.detector_id === "workflow-failure-streak");
  const les = detectors.find((d) => d.detector_id === "litellm-error-spike");
  check("workflow-failure-streak has 3 knobs", wfs?.knobs?.length === 3, `got ${wfs?.knobs?.length}`);
  check("litellm-error-spike has 3 knobs", les?.knobs?.length === 3, `got ${les?.knobs?.length}`);
  const sampleKnob = les?.knobs?.find((k) => k.key === "error_rate_threshold");
  check("knob carries data_type", sampleKnob?.data_type === "integer", `got ${sampleKnob?.data_type}`);
  check("knob carries value (20 default)", sampleKnob?.value === 20, `got ${sampleKnob?.value}`);

  // Capture original threshold so finally restores even on hard fail.
  cleanup.configRowsToRestore.push({
    detector_id: "litellm-error-spike",
    key: "error_rate_threshold",
    original_value: sampleKnob.value,
  });

  // ── (2) Validation rejection - one probe per JS value type ────────
  console.log("\n[2] Validation rejection - bad values must 400, no DB write");
  const cases = [
    { label: "integer out of range (threshold_n=0)", path: "/v1/kairos/config/workflow-failure-streak/threshold_n", value: 0, mustContain: "≥ 1" },
    { label: "float for integer rule (threshold_n=1.5)", path: "/v1/kairos/config/workflow-failure-streak/threshold_n", value: 1.5, mustContain: "integer" },
    { label: "boolean for integer rule (min_calls=true)", path: "/v1/kairos/config/litellm-error-spike/min_calls", value: true, mustContain: "integer" },
    { label: "string for integer rule (window_minutes='abc')", path: "/v1/kairos/config/litellm-error-spike/window_minutes", value: "abc", mustContain: "1-1440" },
  ];
  for (const c of cases) {
    const before = await query(
      `SELECT value FROM kairos_detector_config WHERE detector_id || '.' || key = $1`,
      [c.path.split("/").slice(-2).join(".")],
    );
    const beforeValue = before.rows[0]?.value;
    const r = await api("PUT", c.path, { value: c.value });
    check(`${c.label} → 400`, r.status === 400, `got ${r.status}`);
    check(`  error message references the rule`, typeof r.body?.error === "string" && r.body.error.includes(c.mustContain), r.body?.error ?? "(none)");
    const after = await query(
      `SELECT value FROM kairos_detector_config WHERE detector_id || '.' || key = $1`,
      [c.path.split("/").slice(-2).join(".")],
    );
    check(`  DB row unchanged`, JSON.stringify(after.rows[0]?.value) === JSON.stringify(beforeValue), `before=${JSON.stringify(beforeValue)} after=${JSON.stringify(after.rows[0]?.value)}`);
  }

  // ── (1) End-to-end hot reload through HTTP ───────────────────────
  console.log("\n[1] End-to-end hot reload - PUT /v1/kairos/config/.../error_rate_threshold");
  // Set up the 17.24% scenario.
  for (let i = 0; i < 24; i++) {
    await query(
      `INSERT INTO cost_log (model_name, model_provider, input_tokens, output_tokens, cost_usd, latency_ms, context, status, created_at)
        VALUES ($1, 'test', 10, 5, 0.001, 100, 'config-ui-verify', 'success', NOW() - INTERVAL '5 minutes')`,
      [SYNTHETIC_MODEL],
    );
  }
  for (let i = 0; i < 5; i++) {
    await query(
      `INSERT INTO cost_log (model_name, model_provider, input_tokens, output_tokens, cost_usd, latency_ms, context, status, error_class, error_message, created_at)
        VALUES ($1, 'test', 0, 0, 0, 100, 'config-ui-verify', 'error', 'Error', $2, NOW() - INTERVAL '5 minutes')`,
      [SYNTHETIC_MODEL, `synthetic config-ui-verify error #${i + 1}`],
    );
  }
  // Step 1a: PUT 15 via HTTP.
  const tBeforePut = new Date();
  const put = await api("PUT", "/v1/kairos/config/litellm-error-spike/error_rate_threshold", { value: 15 });
  check("PUT 200", put.status === 200, `got ${put.status}`);
  check("PUT response carries new value (15)", put.body?.knob?.value === 15, `got ${put.body?.knob?.value}`);

  // Step 1b: confirm DB row updated.
  const dbCheck = await query(
    `SELECT value FROM kairos_detector_config WHERE detector_id = 'litellm-error-spike' AND key = 'error_rate_threshold'`,
  );
  check("DB row updated to 15", dbCheck.rows[0]?.value === 15, `got ${dbCheck.rows[0]?.value}`);

  // Step 1c: capture audit log entry written by PUT.
  const auditPut = await query(
    `SELECT level, component, message, metadata
       FROM log_entries
      WHERE component = 'kairos-config'
        AND created_at >= $1
      ORDER BY created_at DESC LIMIT 1`,
    [tBeforePut],
  );
  check("audit log entry written", auditPut.rows.length === 1);
  const meta = auditPut.rows[0]?.metadata ?? {};
  check("  metadata.detector_id", meta.detector_id === "litellm-error-spike", JSON.stringify(meta.detector_id));
  check("  metadata.key", meta.key === "error_rate_threshold", JSON.stringify(meta.key));
  check("  metadata.old", meta.old === 20, JSON.stringify(meta.old));
  check("  metadata.new", meta.new === 15, JSON.stringify(meta.new));
  check("  metadata.action = 'update'", meta.action === "update", JSON.stringify(meta.action));

  // Step 1d: drive a tick; alert must fire on the lowered threshold.
  await query(
    `UPDATE kairos_detector_state SET last_evaluated_at = NOW() - INTERVAL '5 minutes', last_outcome = 'ok' WHERE detector_id = 'litellm-error-spike'`,
  );
  await evaluateOnceForTest();
  const dedupeKey = `litellm-error-spike:${SYNTHETIC_MODEL}`;
  const alerts = await query(
    `SELECT id, severity, context FROM alerts WHERE detector_id = 'litellm-error-spike' AND dedupe_key = $1 AND resolved_at IS NULL`,
    [dedupeKey],
  );
  check("alert fires after UI write (threshold=15, rate=17.24%)", alerts.rows.length === 1, `got ${alerts.rows.length}`);
  const errorRate = Number(alerts.rows[0]?.context?.errorRate);
  check("alert errorRate ≈ 17.24%", errorRate >= 17 && errorRate < 18, `got ${errorRate}`);

  // ── (3) Reset-to-default round trip ───────────────────────────────
  console.log("\n[3] DELETE /v1/kairos/config/.../error_rate_threshold - reset round trip");
  const tBeforeDel = new Date();
  const del = await api("DELETE", "/v1/kairos/config/litellm-error-spike/error_rate_threshold");
  check("DELETE 204", del.status === 204, `got ${del.status}`);

  const afterDel = await query(
    `SELECT value FROM kairos_detector_config WHERE detector_id = 'litellm-error-spike' AND key = 'error_rate_threshold'`,
  );
  check("row deleted", afterDel.rows.length === 0, `rows=${afterDel.rows.length}`);

  // GET reflects the deletion.
  const list2 = await api("GET", "/v1/kairos/config");
  const les2 = list2.body?.detectors?.find((d) => d.detector_id === "litellm-error-spike");
  check("GET shows 2 knobs (was 3) for litellm-error-spike", les2?.knobs?.length === 2, `got ${les2?.knobs?.length}`);

  // Audit log for DELETE.
  const auditDel = await query(
    `SELECT metadata FROM log_entries WHERE component = 'kairos-config' AND created_at >= $1 ORDER BY created_at DESC LIMIT 1`,
    [tBeforeDel],
  );
  check("audit log for reset action", auditDel.rows[0]?.metadata?.action === "reset", JSON.stringify(auditDel.rows[0]?.metadata?.action));
  check("  metadata.old (was 15 at reset)", auditDel.rows[0]?.metadata?.old === 15, JSON.stringify(auditDel.rows[0]?.metadata?.old));
  check("  metadata.new is null (reset)", auditDel.rows[0]?.metadata?.new === null, JSON.stringify(auditDel.rows[0]?.metadata?.new));

  // Resolve the active alert to clear evaluator state, then confirm
  // const fallback (20) is in effect - re-running with the same 17.24%
  // data should NOT fire. Resolve first because dedupe would otherwise
  // suppress a fresh fire even when the threshold logic doesn't gate.
  await query(
    `UPDATE alerts SET resolved_at = NOW() WHERE detector_id = 'litellm-error-spike' AND dedupe_key = $1`,
    [dedupeKey],
  );
  await query(
    `UPDATE kairos_detector_state SET last_evaluated_at = NOW() - INTERVAL '5 minutes', last_outcome = 'ok' WHERE detector_id = 'litellm-error-spike'`,
  );
  await evaluateOnceForTest();
  const after2 = await query(
    `SELECT COUNT(*)::int AS n FROM alerts WHERE detector_id = 'litellm-error-spike' AND dedupe_key = $1 AND resolved_at IS NULL`,
    [dedupeKey],
  );
  check("after reset, 17.24% scenario does NOT fire (fallback to const=20)", after2.rows[0].n === 0, `got ${after2.rows[0].n}`);
  // Reset row was deleted on DELETE; remove from cleanup since there's
  // nothing to restore - but keep entry so finally re-INSERTs the seed.
  console.log("  → reset confirmed: row gone, const fallback active.");

  console.log(`\n=== ${failed === 0 ? "ALL PASS" : `FAILED ${failed}`} ===`);
} catch (err) {
  console.error("\nVERIFICATION ERROR:", err?.stack ?? err?.message ?? err);
  failed++;
} finally {
  console.log("\n[cleanup - runs even on test failure]");
  // Re-insert the seed row at its original value if missing.
  for (const r of cleanup.configRowsToRestore) {
    await query(
      `INSERT INTO kairos_detector_config (detector_id, key, value, data_type, description)
            VALUES ($1, $2, $3::jsonb, 'integer', 'restored by config-ui-verify')
       ON CONFLICT (detector_id, key) DO UPDATE
            SET value = EXCLUDED.value, updated_at = NOW()`,
      [r.detector_id, r.key, JSON.stringify(r.original_value)],
    );
    console.log(`  restored ${r.detector_id}.${r.key} = ${JSON.stringify(r.original_value)}`);
  }
  for (const m of cleanup.syntheticModels) {
    await query(`DELETE FROM alerts WHERE detector_id = 'litellm-error-spike' AND dedupe_key = $1`, [`litellm-error-spike:${m}`]);
    await query(`DELETE FROM cost_log WHERE model_name = $1`, [m]);
  }
  console.log(`  deleted ${cleanup.syntheticModels.length} synthetic model(s) + their alerts`);
}

process.exit(failed === 0 ? 0 : 1);
