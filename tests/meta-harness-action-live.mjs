// Live integration test: proves the meta-harness doesn't just *advise* - it
// actually EXECUTES actions that change the running system.
//
// It drives the real path end-to-end against the live container:
//   1. snapshot the current scan interval (meta_harness_config)
//   2. insert a recommendation carrying a real executable action
//      (meta_harness.set_interval - low-risk, fully reversible)
//   3. apply it through the actual HTTP endpoint the operator/UI uses
//      (POST /v1/meta-harness/recommendations/:id/apply)
//   4. assert the running system's config actually changed
//   5. revert (through the same code path, so the cron reschedules) + clean up
//
// Run INSIDE the api container (has DB env + the app on :3000):
//   docker cp tests/meta-harness-action-live.mjs sandcastles-api:/app/ &&
//   docker exec sandcastles-api node /app/meta-harness-action-live.mjs
import { query } from "./dist/lib/db.js";
import { updateMetaHarnessConfig } from "./dist/lib/meta-harness/schedule.js";

const API = process.env.API_BASE ?? "http://127.0.0.1:3000";
const fail = (m) => { console.log("FAIL " + m); process.exit(1); };

const before = (await query("SELECT interval_hours FROM meta_harness_config WHERE id=1")).rows[0]?.interval_hours;
if (before == null) fail("no meta_harness_config row");
const target = before !== 6 ? 6 : 12; // a distinct, valid (1-720) interval

// Insert a recommendation with a genuine executable action.
const rec = (await query(
  `INSERT INTO meta_harness_changes (title, rationale, category, severity, risk_level, status, action)
   VALUES ($1, $2, 'test', 'info', 'low', 'pending', $3::jsonb) RETURNING id`,
  [
    `[live-action-test] set scan interval to ${target}h`,
    "Automated proof that the meta-harness executor changes the running system.",
    JSON.stringify({ type: "meta_harness.set_interval", params: { interval_hours: target } }),
  ],
)).rows[0].id;

let passed = false;
try {
  // Apply through the real operator endpoint.
  const res = await fetch(`${API}/v1/meta-harness/recommendations/${rec}/apply`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
  });
  const body = await res.json().catch(() => ({}));
  const after = (await query("SELECT interval_hours FROM meta_harness_config WHERE id=1")).rows[0]?.interval_hours;

  passed =
    res.status === 200 &&
    body.status === "applied" &&
    body.execution_result?.ok === true &&
    Number(after) === target &&
    Number(before) !== Number(after);

  console.log(JSON.stringify({
    apply_http: res.status,
    rec_status: body.status,
    executor_ok: body.execution_result?.ok,
    interval_before: before,
    interval_after: after,
    target,
    PASS: passed,
  }));
} finally {
  // Revert through the same executor path (so the BullMQ cron reschedules back),
  // then remove the synthetic recommendation.
  await updateMetaHarnessConfig({ interval_hours: before }).catch(() => {});
  await query("DELETE FROM meta_harness_changes WHERE id = $1", [rec]).catch(() => {});
}

process.exit(passed ? 0 : 1);
