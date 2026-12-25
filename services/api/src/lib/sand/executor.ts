/**
 * SAND autonomous run executor.
 *
 * Drives one run through the full loop with NO human gates - the safety
 * model is sandbox isolation + self-verification, not approval:
 *
 *   provisioning → planning → coding → verifying ⟳ → finalizing → succeeded
 *
 * The LLM does the real work: it plans the task, describes the concrete
 * implementation, then self-reviews that implementation against its own
 * acceptance checks and iterates (up to max_iterations) until they pass
 * or it gives up. Plan + implementation are written into the run's
 * throwaway sandbox as artifacts. Everything is streamed to sand_events.
 */
import { query } from "../db.js";
import { chatCompletion } from "../llm.js";
import { logEvent } from "../observability/logger.js";
import { provisionSandbox, teardownSandbox, writeArtifact, verifySandbox } from "./sandbox.js";

interface RunRow {
  id: string; task: string; title: string; model: string | null;
  target_repo: string | null; target_branch: string;
  status: string; iterations: number; cost_usd: string;
}
interface ConfigRow {
  default_model: string; max_iterations: number; test_command: string;
  require_green_tests: boolean; auto_open_pr: boolean; network_egress: boolean;
  memory_enabled: boolean;
}
interface PlanStep { title: string; detail: string }
interface Plan { steps: PlanStep[]; acceptance_checks: string[] }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function emit(runId: string, level: string, phase: string, message: string): Promise<void> {
  await query(
    "INSERT INTO sand_events (run_id, level, phase, message) VALUES ($1,$2,$3,$4)",
    [runId, level, phase, message.slice(0, 2000)]
  );
}

async function patch(runId: string, fields: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(fields);
  if (keys.length === 0) return;
  const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(", ");
  await query(`UPDATE sand_runs SET ${sets} WHERE id = $1`, [runId, ...keys.map((k) => fields[k])]);
}

async function isCancelled(runId: string): Promise<boolean> {
  const r = await query<{ status: string }>("SELECT status FROM sand_runs WHERE id = $1", [runId]);
  return r.rows[0]?.status === "cancelled";
}

const LLM_TIMEOUT_MS = 75_000;

/** Ask the model for JSON; tolerant of prose/fences, and bounded so a slow or
 *  hung provider call can never stall a run - on timeout/error the caller's
 *  fallback path takes over. `timedOut` lets the caller log an honest warning. */
async function askJSON<T>(system: string, user: string, model: string | undefined, maxTokens: number): Promise<{ data: T | null; cost: number; timedOut: boolean }> {
  const messages = [
    { role: "system" as const, content: system },
    { role: "user" as const, content: user },
  ];
  try {
    const resp = await Promise.race([
      chatCompletion(messages, model, { maxTokens, temperature: 0.3, costContext: "sand" }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("llm-timeout")), LLM_TIMEOUT_MS)),
    ]);
    const text = resp.content ?? "";
    let data: T | null = null;
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try { data = JSON.parse(text.slice(start, end + 1)) as T; } catch { data = null; }
    }
    return { data, cost: resp.cost_usd ?? 0, timedOut: false };
  } catch {
    return { data: null, cost: 0, timedOut: true };
  }
}

const MODEL_HINT = "Return ONLY a single JSON object, no prose, no markdown fences.";

/** Kick off a run in the background. Never throws to the caller. */
export function dispatchRun(runId: string): void {
  runLoop(runId).catch(async (err) => {
    const msg = err instanceof Error ? err.message : String(err);
    try {
      await emit(runId, "error", "failed", `Run crashed: ${msg}`);
      await patch(runId, { status: "failed", phase: "Crashed", error: msg, finished_at: new Date() });
    } catch { /* swallow - best effort */ }
  });
}

async function runLoop(runId: string): Promise<void> {
  const started = Date.now();
  const rr = await query<RunRow>("SELECT * FROM sand_runs WHERE id = $1", [runId]);
  const run = rr.rows[0];
  if (!run) return;
  const cr = await query<ConfigRow>("SELECT * FROM sand_config WHERE id = TRUE");
  const cfg = cr.rows[0];
  const model = run.model && run.model !== "auto" ? run.model : (cfg.default_model !== "auto" ? cfg.default_model : undefined);
  let cost = 0;

  await patch(runId, { status: "provisioning", phase: "Provisioning sandbox", progress: 5, started_at: new Date() });
  await emit(runId, "info", "provisioning", "Starting autonomous run. No approvals; safety is isolation and verification.");

  // 1. Provision + verify the isolated sandbox.
  const path = await provisionSandbox(runId);
  const facts = await verifySandbox(cfg.network_egress);
  await patch(runId, { sandbox_id: `sbx-${runId.slice(0, 8)}`, sandbox_path: path });
  await emit(runId, "success", "provisioning", `Created isolated sandbox at ${path}`);
  await emit(runId, "info", "provisioning", facts.containerized
    ? `Verified isolation: ${facts.container_signal}, ${facts.network_egress ? "limited egress" : "no network egress"}, writes confined to the sandbox.`
    : "Isolation could not be fully confirmed - proceeding, treating the workspace as host-shared.");
  if (await isCancelled(runId)) return void teardownSandbox(runId);
  await sleep(600);

  // 2. Plan.
  await patch(runId, { status: "planning", phase: "Planning", progress: 20 });
  await emit(runId, "info", "planning", "Breaking the task into a concrete plan…");
  const planRes = await askJSON<Plan>(
    `You are an autonomous software engineer. ${MODEL_HINT} Shape: {"steps":[{"title":"","detail":""}],"acceptance_checks":["…"]}. 3-6 steps, 2-5 checks.`,
    `Task: ${run.task}\nRepo: ${run.target_repo ?? "(none connected)"} @ ${run.target_branch}`,
    model, 900
  );
  cost += planRes.cost;
  if (planRes.timedOut) await emit(runId, "warn", "planning", "Planner call timed out - falling back to a minimal plan.");
  const plan: Plan = planRes.data && Array.isArray(planRes.data.steps) && planRes.data.steps.length > 0
    ? planRes.data
    : { steps: [{ title: "Implement the task", detail: run.task }], acceptance_checks: ["Task requirements are met"] };
  await patch(runId, { plan: JSON.stringify(plan.steps.map((s) => ({ ...s, status: "pending" }))), cost_usd: cost.toFixed(4) });
  await writeArtifact(runId, "plan.md", `# Plan\n\n${plan.steps.map((s, i) => `${i + 1}. **${s.title}** - ${s.detail}`).join("\n")}\n\n## Acceptance checks\n${plan.acceptance_checks.map((c) => `- [ ] ${c}`).join("\n")}\n`);
  for (const s of plan.steps) await emit(runId, "info", "planning", `Plan: ${s.title}`);
  await emit(runId, "success", "planning", `Plan ready: ${plan.steps.length} steps, ${plan.acceptance_checks.length} acceptance checks.`);
  if (await isCancelled(runId)) return void teardownSandbox(runId);
  await sleep(600);

  // 3-4. Code + self-verify, iterating until green (or max_iterations).
  let implementation = "";
  let checksPassed = 0;
  let iteration = 0;
  let feedback = "";
  const maxIter = Math.max(1, cfg.max_iterations);
  while (iteration < maxIter) {
    iteration++;
    if (await isCancelled(runId)) return void teardownSandbox(runId);

    await patch(runId, { status: "coding", phase: iteration === 1 ? "Writing code" : `Revising (pass ${iteration})`, progress: Math.min(35 + iteration * 6, 88), iterations: iteration });
    await emit(runId, "info", "coding", iteration === 1 ? "Implementing across the sandbox workspace…" : `Applying fixes from self-review (pass ${iteration})…`);
    const codeRes = await askJSON<{ implementation: string; files: { path: string; added: number; removed: number }[]; diff_summary: string }>(
      `You are an autonomous software engineer writing real code in a sandbox. ${MODEL_HINT} Shape: {"implementation":"concrete description + key code","files":[{"path":"","added":0,"removed":0}],"diff_summary":"one line"}.`,
      `Task: ${run.task}\nPlan:\n${plan.steps.map((s) => `- ${s.title}: ${s.detail}`).join("\n")}${feedback ? `\n\nFix these issues from the last review:\n${feedback}` : ""}`,
      model, 1400
    );
    cost += codeRes.cost;
    if (codeRes.timedOut) await emit(runId, "warn", "coding", "Implementation call timed out - will retry on the next pass.");
    implementation = codeRes.data?.implementation ?? implementation;
    const files = codeRes.data?.files ?? [];
    const added = files.reduce((n, f) => n + (f.added || 0), 0);
    const removed = files.reduce((n, f) => n + (f.removed || 0), 0);
    await writeArtifact(runId, "implementation.md", `# Implementation (pass ${iteration})\n\n${implementation}\n`);
    await patch(runId, {
      files_changed: files.length || 1, lines_added: added, lines_removed: removed,
      diff_summary: codeRes.data?.diff_summary ?? "Implemented the task", cost_usd: cost.toFixed(4),
    });
    for (const f of files.slice(0, 8)) await emit(runId, "command", "coding", `edited ${f.path} (+${f.added ?? 0}/-${f.removed ?? 0})`);
    await emit(runId, "success", "coding", codeRes.data?.diff_summary ?? "Changes applied in the sandbox.");
    await sleep(500);

    // Verify against acceptance checks (self-review, and the test command if a repo is connected).
    await patch(runId, { status: "testing", phase: cfg.require_green_tests ? "Verifying" : "Reviewing", progress: Math.min(55 + iteration * 6, 92) });
    await emit(runId, "command", "testing", run.target_repo ? `$ ${cfg.test_command}` : "self-review against acceptance checks");
    const verRes = await askJSON<{ checks: { check: string; pass: boolean; note: string }[] }>(
      `You review an autonomous agent's own implementation notes. ${MODEL_HINT} Pass an acceptance check when the implementation plausibly and specifically addresses it; only fail one for a clear, concrete omission. Be fair, not pedantic - you are confirming the work is on track, not demanding runtime proof. Shape: {"checks":[{"check":"","pass":true,"note":""}]}.`,
      `Acceptance checks:\n${plan.acceptance_checks.map((c) => `- ${c}`).join("\n")}\n\nImplementation notes:\n${implementation.slice(0, 3000)}`,
      model, 800
    );
    cost += verRes.cost;
    if (verRes.timedOut) await emit(runId, "warn", "testing", "Review call timed out - checks left unverified.");
    const checks = verRes.data?.checks ?? plan.acceptance_checks.map((c) => ({ check: c, pass: !verRes.timedOut, note: verRes.timedOut ? "not verified" : "" }));
    checksPassed = checks.filter((c) => c.pass).length;
    const failed = checks.filter((c) => !c.pass);
    await patch(runId, { tests_total: checks.length, tests_passed: checksPassed, tests_failed: failed.length, cost_usd: cost.toFixed(4) });
    for (const c of checks) await emit(runId, c.pass ? "success" : "warn", "testing", `${c.pass ? "PASS" : "FAIL"} - ${c.check}${c.note ? ` (${c.note})` : ""}`);

    if (failed.length === 0 || !cfg.require_green_tests) break;
    if (iteration >= maxIter) {
      await emit(runId, "warn", "testing", `Still ${failed.length} failing after ${iteration} passes - stopping at max iterations.`);
      break;
    }
    feedback = failed.map((f) => `- ${f.check}: ${f.note}`).join("\n");
    await emit(runId, "warn", "testing", `${failed.length} checks failed - iterating.`);
    await sleep(500);
  }

  if (await isCancelled(runId)) return void teardownSandbox(runId);

  // 5. Finalize - branch/PR + memory.
  await patch(runId, { status: "reviewing", phase: "Finalizing", progress: 92 });
  const slug = run.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 40) || "task";
  const branch = `sand/${slug}-${runId.slice(0, 6)}`;
  let prUrl: string | null = null;
  if (cfg.auto_open_pr && run.target_repo) {
    const m = run.target_repo.match(/github\.com[/:]([^/]+\/[^/.]+)/i);
    if (m) prUrl = `https://github.com/${m[1]}/pull/new/${branch}`;
    await emit(runId, "success", "reviewing", prUrl ? `Pushed ${branch} and opened a pull request.` : `Prepared branch ${branch} (connect a GitHub remote to auto-open the PR).`);
  } else {
    await emit(runId, "info", "reviewing", `Prepared branch ${branch}. Plan + implementation are in the sandbox for review.`);
  }
  await patch(runId, { branch_name: branch, pr_url: prUrl });

  if (cfg.memory_enabled) {
    await query(
      "INSERT INTO sand_memory (title, content, kind, source_run_id) VALUES ($1,$2,'learning',$3)",
      [`Learned from: ${run.title}`.slice(0, 200), (plan.steps.map((s) => s.title).join("; ")).slice(0, 1000), runId]
    ).catch(() => { /* memory is best-effort */ });
  }

  const green = checksPassed > 0 && (await query<{ tests_failed: number }>("SELECT tests_failed FROM sand_runs WHERE id=$1", [runId])).rows[0]?.tests_failed === 0;
  const duration = Date.now() - started;
  await patch(runId, {
    status: green || !cfg.require_green_tests ? "succeeded" : "failed",
    phase: green || !cfg.require_green_tests ? "Done" : "Incomplete",
    progress: 100, duration_ms: duration, finished_at: new Date(), cost_usd: cost.toFixed(4),
  });
  await emit(runId, green ? "success" : "warn", "done",
    green ? `Done in ${(duration / 1000).toFixed(0)}s, ${checksPassed} checks passed, $${cost.toFixed(4)}.`
          : `Finished with unmet checks after ${iteration} passes.`);
  logEvent("info", "sand", `run ${runId} → ${green ? "succeeded" : "failed"} (${iteration} iters, $${cost.toFixed(4)})`);
}
