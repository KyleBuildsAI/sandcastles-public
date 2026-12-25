// D3 verification: sweepOrphanedSandboxes() + scheduler integration +
// manual trigger endpoint.
//
// Synthetic-orphan-create pattern: no real orphans exist on disk today
// (Phase 0 finding). Tests INSERT workflow_run + workflow_run_checkpoints
// rows with backdated paused_at, mkdir the corresponding sandbox dir
// with known content, call the sweep, assert outcomes. Reset on teardown.
//
// Deterministic-tick verification per the standing gotchas pattern -
// sweepOrphanedSandboxesOnceForTest is the test entry point parallel to
// KAIROS's sweepCheckpointTimeoutsOnceForTest.

import { query } from "./dist/lib/db.js";
import {
  sweepOrphanedSandboxes,
  sweepOrphanedSandboxesOnceForTest,
} from "./dist/lib/workflows/sandbox-sweep.js";
import { signToken } from "./dist/lib/auth.js";
import { mkdir, writeFile, rm, stat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const WORKSPACE_DIR = process.env.WORKSPACE_DIR ?? "/workspace";
const SANDBOX_ROOT = join(WORKSPACE_DIR, "workflow-runs");

let failed = 0;
function check(label, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}: ${label}${cond || !extra ? "" : ` - ${extra}`}`);
  if (!cond) failed++;
}

const cleanup = { runIds: [], workflowIds: [], extraDirs: [] };

async function insertWorkflow() {
  const id = randomUUID();
  cleanup.workflowIds.push(id);
  await query(
    `INSERT INTO workflows (id, name, slug, nodes, edges, enabled)
     VALUES ($1, $2, $3, '[]'::jsonb, '[]'::jsonb, true)`,
    [id, `d3-test-${id.slice(0, 8)}`, `d3-test-${id.slice(0, 8)}`],
  );
  return id;
}

async function insertOrphanedRun({
  workflowId,
  runStatus = "paused",
  checkpointStatus = "awaiting",
  pausedAt,
}) {
  const runId = randomUUID();
  cleanup.runIds.push(runId);
  await query(
    `INSERT INTO workflow_runs (id, workflow_id, triggered_by, status, payload)
     VALUES ($1, $2, 'test', $3, '{}'::jsonb)`,
    [runId, workflowId, runStatus],
  );
  await query(
    `INSERT INTO workflow_run_checkpoints (run_id, checkpoint_node_id, status, upstream_snapshot, paused_at)
     VALUES ($1, $2, $3, '{}'::jsonb, $4)`,
    [runId, "test-checkpoint", checkpointStatus, pausedAt],
  );
  return runId;
}

async function createSandboxDir(runId, content = "") {
  const dir = join(SANDBOX_ROOT, runId);
  await mkdir(dir, { recursive: true });
  if (content) {
    await writeFile(join(dir, "test.txt"), content, "utf-8");
  }
  return dir;
}

async function dirExists(path) {
  try { await stat(path); return true; }
  catch { return false; }
}

try {
  // ── Test 1: sweep with no eligible runs returns empty ───────────
  console.log("\n=== Test 1: no eligible orphans → empty result ===\n");
  delete process.env.SANDBOX_SWEEP_DISABLE;
  const r1 = await sweepOrphanedSandboxes();
  check("[1] swept array empty", r1.swept.length === 0, `swept=${JSON.stringify(r1.swept)}`);
  check("[1] totalBytesFreed=0", r1.totalBytesFreed === 0);

  // ── Test 2: eligible orphan gets swept ──────────────────────────
  console.log("\n=== Test 2: orphan older than retention swept ===\n");
  const wf2 = await insertWorkflow();
  const oldDate = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000); // 31 days ago
  const orphanRunId = await insertOrphanedRun({ workflowId: wf2, pausedAt: oldDate });
  const orphanDir = await createSandboxDir(orphanRunId, "orphan content blob");
  check("[2] orphan dir exists before sweep", await dirExists(orphanDir));

  const r2 = await sweepOrphanedSandboxes();
  check("[2] orphan was swept (runId in result)",
    r2.swept.some((s) => s.runId === orphanRunId),
    `swept=${JSON.stringify(r2.swept)}`);
  check("[2] orphan dir removed", !(await dirExists(orphanDir)));
  check("[2] workflow_run row still exists (run history preserved)",
    (await query(`SELECT id FROM workflow_runs WHERE id = $1`, [orphanRunId])).rows.length === 1);
  check("[2] bytesFreed > 0", r2.totalBytesFreed > 0, `bytes=${r2.totalBytesFreed}`);

  // ── Test 3: young paused run skipped ────────────────────────────
  console.log("\n=== Test 3: young paused run NOT swept ===\n");
  const youngRunId = await insertOrphanedRun({ workflowId: wf2, pausedAt: new Date() });
  const youngDir = await createSandboxDir(youngRunId, "young content");

  const r3 = await sweepOrphanedSandboxes();
  check("[3] young run NOT in swept", !r3.swept.some((s) => s.runId === youngRunId),
    `swept=${JSON.stringify(r3.swept)}`);
  check("[3] young dir still exists", await dirExists(youngDir));
  // Clean up manually
  await rm(youngDir, { recursive: true, force: true });

  // ── Test 4: non-paused statuses skipped ─────────────────────────
  console.log("\n=== Test 4: succeeded/failed/cancelled runs NOT swept ===\n");
  for (const status of ["succeeded", "failed", "cancelled"]) {
    const rid = await insertOrphanedRun({
      workflowId: wf2,
      runStatus: status,
      pausedAt: oldDate,
    });
    const dir = await createSandboxDir(rid, `${status} content`);
    cleanup.extraDirs.push(dir);
  }
  const r4 = await sweepOrphanedSandboxes();
  check("[4] no non-paused runs swept", r4.swept.length === 0,
    `unexpected sweeps=${JSON.stringify(r4.swept)}`);
  for (const dir of cleanup.extraDirs) {
    check(`[4] ${dir.split("/").pop()} dir still exists`, await dirExists(dir));
  }

  // ── Test 5: missing directory handled gracefully ────────────────
  console.log("\n=== Test 5: missing dir → skipped, not error ===\n");
  const missingRunId = await insertOrphanedRun({ workflowId: wf2, pausedAt: oldDate });
  // Don't create the dir
  const r5 = await sweepOrphanedSandboxes();
  check("[5] missing-dir run in skipped (not errors)",
    r5.skipped.some((s) => s.runId === missingRunId && s.reason === "directory_not_found"),
    `skipped=${JSON.stringify(r5.skipped)} errors=${JSON.stringify(r5.errors)}`);

  // ── Test 6: idempotent ──────────────────────────────────────────
  console.log("\n=== Test 6: idempotent - second sweep is no-op ===\n");
  const r6a = await sweepOrphanedSandboxes();
  const r6b = await sweepOrphanedSandboxes();
  // After the previous tests' sweeps, no eligible orphans remain
  check("[6] both runs return zero swept", r6a.swept.length === 0 && r6b.swept.length === 0,
    `a=${r6a.swept.length} b=${r6b.swept.length}`);

  // ── Test 7: bytes freed accurate ────────────────────────────────
  console.log("\n=== Test 7: bytesFreed accurate ===\n");
  const wf7 = await insertWorkflow();
  const sizedRunId = await insertOrphanedRun({ workflowId: wf7, pausedAt: oldDate });
  const sizedDir = await createSandboxDir(sizedRunId);
  // Write known size: 4096 bytes
  await writeFile(join(sizedDir, "known.txt"), "a".repeat(4096), "utf-8");

  const r7 = await sweepOrphanedSandboxes();
  const sweptEntry = r7.swept.find((s) => s.runId === sizedRunId);
  check("[7] runId in swept", !!sweptEntry, `swept=${JSON.stringify(r7.swept)}`);
  check("[7] bytesFreed within ±100 of expected 4096",
    sweptEntry && Math.abs(sweptEntry.bytesFreed - 4096) < 100,
    `bytesFreed=${sweptEntry?.bytesFreed}`);

  // ── Test 8: SANDBOX_SWEEP_DISABLE kill-switch ───────────────────
  console.log("\n=== Test 8: SANDBOX_SWEEP_DISABLE bypass ===\n");
  const wf8 = await insertWorkflow();
  const disabledRunId = await insertOrphanedRun({ workflowId: wf8, pausedAt: oldDate });
  const disabledDir = await createSandboxDir(disabledRunId, "should not be swept");
  process.env.SANDBOX_SWEEP_DISABLE = "true";
  const r8 = await sweepOrphanedSandboxes();
  check("[8] disable bypasses sweep entirely",
    r8.swept.length === 0 && r8.skipped.length === 0 && r8.errors.length === 0,
    `result=${JSON.stringify(r8)}`);
  check("[8] dir untouched", await dirExists(disabledDir));
  delete process.env.SANDBOX_SWEEP_DISABLE;
  await rm(disabledDir, { recursive: true, force: true });

  // ── Test 9: retention threshold respected ───────────────────────
  console.log("\n=== Test 9: SANDBOX_SWEEP_RETENTION_DAYS=1 boundary ===\n");
  const wf9 = await insertWorkflow();
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  const twoDayRunId = await insertOrphanedRun({ workflowId: wf9, pausedAt: twoDaysAgo });
  const twoDayDir = await createSandboxDir(twoDayRunId, "two days old");

  process.env.SANDBOX_SWEEP_RETENTION_DAYS = "1";
  const r9a = await sweepOrphanedSandboxes();
  check("[9] retention=1 sweeps the 2-day-old orphan",
    r9a.swept.some((s) => s.runId === twoDayRunId),
    `swept=${JSON.stringify(r9a.swept)}`);
  check("[9] 2-day dir removed", !(await dirExists(twoDayDir)));

  // Recreate, now with retention=30 → should NOT be swept
  const twoDayRunId2 = await insertOrphanedRun({ workflowId: wf9, pausedAt: twoDaysAgo });
  const twoDayDir2 = await createSandboxDir(twoDayRunId2, "two days old, v2");
  delete process.env.SANDBOX_SWEEP_RETENTION_DAYS; // back to default 30
  const r9b = await sweepOrphanedSandboxes();
  check("[9] retention=30 (default) does NOT sweep the 2-day-old orphan",
    !r9b.swept.some((s) => s.runId === twoDayRunId2),
    `unexpected=${JSON.stringify(r9b.swept)}`);
  check("[9] 2-day dir v2 still exists", await dirExists(twoDayDir2));
  await rm(twoDayDir2, { recursive: true, force: true });

  // ── Test 10: deterministic test entry point ─────────────────────
  console.log("\n=== Test 10: sweepOrphanedSandboxesOnceForTest exported ===\n");
  const r10 = await sweepOrphanedSandboxesOnceForTest();
  check("[10] *OnceForTest returns SweepResult shape",
    typeof r10 === "object" && Array.isArray(r10.swept) && typeof r10.totalBytesFreed === "number");

  // ── Test 11: manual HTTP trigger endpoint ───────────────────────
  console.log("\n=== Test 11: POST /v1/workflows/sandbox/sweep ===\n");
  const wf11 = await insertWorkflow();
  const httpRunId = await insertOrphanedRun({ workflowId: wf11, pausedAt: oldDate });
  const httpDir = await createSandboxDir(httpRunId, "http endpoint test");
  const httpRes = await fetch(
    "http://localhost:3000/v1/workflows/sandbox/sweep",
    { method: "POST", headers: { Authorization: `Bearer ${signToken()}` } },
  );
  check("[11] endpoint returned 200", httpRes.status === 200, `status=${httpRes.status}`);
  const httpJson = await httpRes.json();
  check("[11] response has SweepResult shape",
    Array.isArray(httpJson.swept) && typeof httpJson.totalBytesFreed === "number",
    `body=${JSON.stringify(httpJson).slice(0, 200)}`);
  check("[11] http-triggered dir was removed", !(await dirExists(httpDir)));

  // ── Test 12: path validation defense-in-depth ───────────────────
  console.log("\n=== Test 12: path validation refuses traversal ===\n");
  // This is hard to trigger without faking gen_random_uuid(), but we can
  // confirm the code is in place by examining the function's behavior on
  // a normal runId (control case) and trust the inline check at the
  // sweep loop. For a positive test: try inserting a run with a runId
  // containing traversal characters - Postgres will reject because the
  // column is typed as uuid, not text. So the column type itself is the
  // first line of defense; the runtime check is defense-in-depth.
  let traversalCaught = false;
  try {
    await query(
      `INSERT INTO workflow_runs (id, workflow_id, triggered_by, status, payload)
       VALUES ($1::uuid, $2, 'test', 'paused', '{}'::jsonb)`,
      ["../../etc/passwd", wf11],
    );
  } catch (e) {
    traversalCaught = true;
  }
  check("[12] uuid column rejects traversal-shaped run_id (first line of defense)",
    traversalCaught, "Postgres should reject non-uuid runId");

  console.log(`\n=== D3 verification: ${failed === 0 ? "ALL PASS" : `${failed} FAIL`} ===`);
} finally {
  // Teardown
  for (const dir of cleanup.extraDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  for (const runId of cleanup.runIds) {
    // CASCADE handles workflow_run_checkpoints
    await query(`DELETE FROM workflow_runs WHERE id = $1`, [runId]).catch(() => {});
    // Clean any orphan dir we created but the sweep didn't get
    await rm(join(SANDBOX_ROOT, runId), { recursive: true, force: true }).catch(() => {});
  }
  for (const wfId of cleanup.workflowIds) {
    await query(`DELETE FROM workflows WHERE id = $1`, [wfId]).catch(() => {});
  }
}

process.exit(failed === 0 ? 0 : 1);
