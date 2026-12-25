/**
 * SAND routes - fully autonomous coding agents.
 *
 * Auth: free via the global authMiddleware mounted in index.ts.
 *
 *   GET    /v1/sand/config            autonomous policy (singleton)
 *   PUT    /v1/sand/config            update policy
 *   GET    /v1/sand/sandbox           machine-verified isolation facts
 *   GET    /v1/sand/runs              list runs (?status= filter)
 *   POST   /v1/sand/runs              hand off a task → dispatch a run
 *   GET    /v1/sand/runs/:id          run detail + streamed events
 *   POST   /v1/sand/runs/:id/cancel   stop a run
 *   POST   /v1/sand/runs/:id/retry    re-dispatch a fresh run from the same task
 *   GET    /v1/sand/metrics           fleet metrics (success rate, cost, …)
 *   GET    /v1/sand/memory            cross-run knowledge base
 *   DELETE /v1/sand/memory/:id        forget an entry
 *
 * The executor + sandbox lib are dynamically imported inside handlers so a
 * future route test can mock them without their module-load side effects.
 */
import { Router, type Request } from "express";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";

const router = Router();

const STATUSES = new Set(["queued", "provisioning", "planning", "coding", "testing", "reviewing", "succeeded", "failed", "cancelled"]);
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

function owner(req: Request): string {
  const u = (req as unknown as { user?: { id?: string; username?: string } }).user;
  return (u && (u.id || u.username)) || "system";
}

// ── Config ────────────────────────────────────────────────────────────────
router.get("/v1/sand/config", async (_req, res) => {
  const r = await query("SELECT * FROM sand_config WHERE id = TRUE");
  res.json(r.rows[0] ?? null);
});

router.put("/v1/sand/config", async (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const sets: string[] = [];
  const vals: unknown[] = [];
  const num = (k: string, min: number, max: number) => {
    if (typeof b[k] === "number" && Number.isFinite(b[k]) && (b[k] as number) >= min && (b[k] as number) <= max) {
      sets.push(`${k} = $${sets.length + 1}`); vals.push(Math.round(b[k] as number));
    }
  };
  const bool = (k: string) => { if (typeof b[k] === "boolean") { sets.push(`${k} = $${sets.length + 1}`); vals.push(b[k]); } };
  const str = (k: string, max: number) => { if (typeof b[k] === "string" && (b[k] as string).length <= max) { sets.push(`${k} = $${sets.length + 1}`); vals.push(b[k]); } };

  str("default_model", 120);
  num("max_parallel", 1, 20);
  num("max_iterations", 1, 20);
  str("test_command", 300);
  bool("require_green_tests");
  bool("auto_open_pr");
  bool("network_egress");
  bool("memory_enabled");
  if (Array.isArray(b.allowed_commands) && (b.allowed_commands as unknown[]).every((c) => typeof c === "string")) {
    sets.push(`allowed_commands = $${sets.length + 1}`); vals.push((b.allowed_commands as string[]).slice(0, 40));
  }
  if (sets.length === 0) { res.status(400).json({ error: "no valid fields" }); return; }
  sets.push("updated_at = now()");
  await query(`UPDATE sand_config SET ${sets.join(", ")} WHERE id = TRUE`, vals);
  const r = await query("SELECT * FROM sand_config WHERE id = TRUE");
  res.json(r.rows[0]);
});

// ── Sandbox verification ────────────────────────────────────────────────────
router.get("/v1/sand/sandbox", async (_req, res) => {
  const cfg = await query<{ network_egress: boolean }>("SELECT network_egress FROM sand_config WHERE id = TRUE");
  const { verifySandbox } = await import("../lib/sand/sandbox.js");
  const facts = await verifySandbox(cfg.rows[0]?.network_egress ?? false);
  res.json(facts);
});

// ── Runs ────────────────────────────────────────────────────────────────────
router.get("/v1/sand/runs", async (req, res) => {
  // Self-heal orphans: the executor runs in-process, so a service restart
  // strands whatever was mid-flight. A live run emits events every few
  // seconds, so a non-terminal run that's gone quiet for 4 minutes is dead.
  await query(
    `UPDATE sand_runs SET status='failed', phase='Interrupted',
        error='Service restarted while the run was in flight', finished_at=now()
     WHERE status NOT IN ('succeeded','failed','cancelled')
       AND created_at < now() - interval '4 minutes'
       AND NOT EXISTS (SELECT 1 FROM sand_events e WHERE e.run_id = sand_runs.id AND e.ts > now() - interval '4 minutes')`
  ).catch(() => { /* best-effort sweep */ });

  const status = typeof req.query.status === "string" && STATUSES.has(req.query.status) ? req.query.status : null;
  const active = req.query.active === "true";
  const where = status ? "WHERE status = $1" : active ? "WHERE status NOT IN ('succeeded','failed','cancelled')" : "";
  const params = status ? [status] : [];
  const r = await query(
    `SELECT id, title, task, model, target_repo, target_branch, status, phase, progress,
            files_changed, lines_added, lines_removed, tests_total, tests_passed, tests_failed,
            iterations, branch_name, pr_url, cost_usd, duration_ms, created_at, started_at, finished_at
     FROM sand_runs ${where} ORDER BY created_at DESC LIMIT 100`, params);
  res.json({ runs: r.rows });
});

router.post("/v1/sand/runs", async (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const task = typeof b.task === "string" ? b.task.trim() : "";
  if (task.length < 3) { res.status(400).json({ error: "task is required" }); return; }
  const title = (typeof b.title === "string" && b.title.trim()) || task.slice(0, 80);
  const targetRepo = typeof b.target_repo === "string" && b.target_repo.trim() ? b.target_repo.trim().slice(0, 300) : null;
  const targetBranch = (typeof b.target_branch === "string" && b.target_branch.trim()) || "main";
  const model = typeof b.model === "string" && b.model.trim() ? b.model.trim().slice(0, 120) : null;

  const r = await query<{ id: string }>(
    `INSERT INTO sand_runs (title, task, target_repo, target_branch, model, owner, status, phase)
     VALUES ($1,$2,$3,$4,$5,$6,'queued','Queued') RETURNING id`,
    [title.slice(0, 200), task.slice(0, 4000), targetRepo, targetBranch.slice(0, 200), model, owner(req)]
  );
  const id = r.rows[0].id;
  const { dispatchRun } = await import("../lib/sand/executor.js");
  dispatchRun(id);
  res.status(201).json({ id, status: "queued" });
});

router.get("/v1/sand/runs/:id", async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) { res.status(400).json({ error: "bad id" }); return; }
  const runR = await query("SELECT * FROM sand_runs WHERE id = $1", [id]);
  if (runR.rows.length === 0) { res.status(404).json({ error: "not found" }); return; }
  const evR = await query("SELECT ts, level, phase, message FROM sand_events WHERE run_id = $1 ORDER BY id ASC LIMIT 500", [id]);
  res.json({ run: runR.rows[0], events: evR.rows });
});

router.post("/v1/sand/runs/:id/cancel", async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) { res.status(400).json({ error: "bad id" }); return; }
  const r = await query<{ status: string }>("SELECT status FROM sand_runs WHERE id = $1", [id]);
  if (r.rows.length === 0) { res.status(404).json({ error: "not found" }); return; }
  if (TERMINAL.has(r.rows[0].status)) { res.status(409).json({ error: "run already finished" }); return; }
  await query("UPDATE sand_runs SET status='cancelled', phase='Cancelled', finished_at=now() WHERE id = $1", [id]);
  await query("INSERT INTO sand_events (run_id, level, phase, message) VALUES ($1,'warn','cancelled','Cancelled by user - tearing down sandbox.')", [id]);
  res.json({ ok: true });
});

router.post("/v1/sand/runs/:id/retry", async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) { res.status(400).json({ error: "bad id" }); return; }
  const src = await query<{ title: string; task: string; target_repo: string | null; target_branch: string; model: string | null }>(
    "SELECT title, task, target_repo, target_branch, model FROM sand_runs WHERE id = $1", [id]);
  if (src.rows.length === 0) { res.status(404).json({ error: "not found" }); return; }
  const s = src.rows[0];
  const r = await query<{ id: string }>(
    `INSERT INTO sand_runs (title, task, target_repo, target_branch, model, owner, status, phase)
     VALUES ($1,$2,$3,$4,$5,$6,'queued','Queued') RETURNING id`,
    [s.title, s.task, s.target_repo, s.target_branch, s.model, owner(req)]);
  const newId = r.rows[0].id;
  const { dispatchRun } = await import("../lib/sand/executor.js");
  dispatchRun(newId);
  res.status(201).json({ id: newId, status: "queued" });
});

// ── Metrics ─────────────────────────────────────────────────────────────────
router.get("/v1/sand/metrics", async (_req, res) => {
  const r = await query<Record<string, string>>(
    `SELECT count(*) AS total,
            count(*) FILTER (WHERE status='succeeded') AS succeeded,
            count(*) FILTER (WHERE status IN ('failed','cancelled')) AS failed,
            count(*) FILTER (WHERE status NOT IN ('succeeded','failed','cancelled')) AS active,
            COALESCE(round(avg(duration_ms) FILTER (WHERE status='succeeded')),0) AS avg_ms,
            COALESCE(sum(cost_usd),0) AS total_cost,
            COALESCE(sum(files_changed),0) AS files_changed
     FROM sand_runs`);
  res.json(r.rows[0]);
});

// ── Memory ──────────────────────────────────────────────────────────────────
router.get("/v1/sand/memory", async (_req, res) => {
  const r = await query("SELECT id, title, content, kind, source_run_id, created_at FROM sand_memory ORDER BY created_at DESC LIMIT 100");
  res.json({ memory: r.rows });
});

router.delete("/v1/sand/memory/:id", async (req, res) => {
  const { id } = req.params;
  if (!UUID_REGEX.test(id)) { res.status(400).json({ error: "bad id" }); return; }
  await query("DELETE FROM sand_memory WHERE id = $1", [id]);
  res.json({ ok: true });
});

export default router;
