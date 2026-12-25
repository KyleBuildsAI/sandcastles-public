/**
 * Work - hand off everyday tasks, get finished results.
 *
 * The SandCastles take on Claude Cowork / ChatGPT agent mode: pick a folder
 * (or start fresh), describe the outcome in plain words, and a general-purpose
 * "Coworker" agent plans, works the files, and delivers outputs. It's a thin,
 * friendly surface over the existing agent runner - runs are normal
 * agent_runs rows (tagged context.work_session) so pause/resume/cancel,
 * steps, budgets, and observability all come for free.
 */
import { Router } from "express";
import { readdir, stat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";
import { taskQueue } from "../lib/queue.js";

const router = Router();
const PROJECTS_DIR = process.env.PROJECTS_DIR ?? "/app/projects";

const COWORKER_PROMPT = `You are Coworker, a capable general-purpose knowledge worker. You handle everyday work: reading and organizing files, summarizing documents, drafting reports and emails, building spreadsheets, researching topics, and preparing deliverables.

Principles:
- Work toward the FINISHED RESULT the user asked for. Don't stop at analysis when they asked for a deliverable.
- Read what's in the workspace folder before assuming what's there.
- Save your outputs as files in the workspace folder with clear names (e.g. "summary.md", "budget.xlsx" via sheet tools, "report-draft.md"). The user receives files, not chat text.
- Plain language. The user is not a developer.
- If the task is ambiguous in a way that changes the deliverable, make the most reasonable assumption and note it in the output rather than stalling.`;

// Every tool here must be GRANTED to the backing assistant (tool_permissions)
// or capability preflight fails the whole run. image_search is deliberately
// absent - it has no grant on the general assistant.
const COWORKER_TOOLS = [
  "file_read", "file_write", "file_list",
  "web_search", "web_fetch",
  "doc_create", "sheet_create",
  "memory_search", "get_current_datetime", "code_execute",
];

/** Find-or-create the built-in Coworker agent. Idempotent; user edits to the
 *  row (model, tools, prompt) survive because we only INSERT when missing. */
async function ensureCoworkerAgent(): Promise<{ id: string }> {
  const existing = await query<{ id: string }>("SELECT id FROM agents WHERE slug = 'coworker'");
  if (existing.rows.length > 0) return existing.rows[0];
  const inserted = await query<{ id: string }>(
    `INSERT INTO agents (name, slug, description, system_prompt, tools, assistant_id, model, enabled, is_template)
     VALUES ('Coworker', 'coworker', 'General-purpose knowledge worker behind the Work page: reads your folder, does the task, saves finished files.', $1, $2, 'general', 'claude-sonnet', true, false)
     ON CONFLICT (slug) DO UPDATE SET updated_at = NOW()
     RETURNING id`,
    [COWORKER_PROMPT, COWORKER_TOOLS],
  );
  return inserted.rows[0];
}

// ─── Start a work session ────────────────────────────────────────────────────
router.post("/v1/work/sessions", async (req, res) => {
  const { task, project_slug } = (req.body ?? {}) as { task?: string; project_slug?: string };
  if (!task || typeof task !== "string" || task.trim().length < 8) {
    res.status(400).json({ error: "Describe the task in at least a short sentence." });
    return;
  }
  try {
    const agent = await ensureCoworkerAgent();

    // Folder: an existing project's folder, or a fresh per-run workspace
    // (the runner creates one when context.project_dir is absent).
    // clarification_mode minimal = Cowork behavior: make the reasonable
    // assumption and note it in the output instead of pausing to ask.
    const context: Record<string, unknown> = { work_session: true, clarification_mode: "minimal" };
    if (project_slug) {
      const proj = await query<{ slug: string; name: string }>(
        "SELECT slug, name FROM projects WHERE slug = $1 AND archived = false", [project_slug]);
      if (proj.rows.length === 0) { res.status(404).json({ error: "Project folder not found" }); return; }
      const dir = join(PROJECTS_DIR, proj.rows[0].slug);
      await mkdir(dir, { recursive: true });
      context.project_dir = dir;
      context.project_name = proj.rows[0].name;
    }

    const run = await query<{ id: string }>(
      `INSERT INTO agent_runs (agent_id, goal, status, context, max_duration_seconds)
       VALUES ($1, $2, 'pending', $3, 3600) RETURNING id`,
      [agent.id, task.trim(), JSON.stringify(context)],
    );
    await taskQueue.add("agent_run", { runId: run.rows[0].id }, { attempts: 1 });
    res.status(201).json({ session_id: run.rows[0].id });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ─── List work sessions ──────────────────────────────────────────────────────
router.get("/v1/work/sessions", async (_req, res) => {
  try {
    const r = await query<Record<string, unknown>>(
      `SELECT id, goal, status, current_step, cost_usd, result, error,
              context->>'project_name' AS project_name,
              created_at, completed_at
         FROM agent_runs
        WHERE context->>'work_session' = 'true'
        ORDER BY created_at DESC LIMIT 50`);
    res.json({ sessions: r.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ─── Outputs: files in the session folder, newest first ─────────────────────
// Files touched during the run (mtime >= started_at) are flagged fresh so the
// UI can show "what this session produced" vs. what was already there.
router.get("/v1/work/sessions/:id/outputs", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "invalid id" }); return; }
  try {
    const runRow = await query<{ context: Record<string, unknown> | null; started_at: Date | null }>(
      `SELECT context, started_at FROM agent_runs
        WHERE id = $1 AND context->>'work_session' = 'true'`, [req.params.id]);
    if (runRow.rows.length === 0) { res.status(404).json({ error: "session not found" }); return; }
    const dir = String(runRow.rows[0].context?.project_dir ?? "");
    if (!dir) { res.json({ files: [] }); return; }
    const startedAt = runRow.rows[0].started_at ? new Date(runRow.rows[0].started_at).getTime() : 0;

    const files: Array<{ path: string; size: number; modified_at: string; fresh: boolean }> = [];
    async function walk(rel: string, depth: number): Promise<void> {
      if (depth > 2 || files.length >= 200) return;
      const entries = await readdir(join(dir, rel), { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const relPath = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) { await walk(relPath, depth + 1); continue; }
        const s = await stat(join(dir, relPath)).catch(() => null);
        if (!s) continue;
        files.push({
          path: relPath, size: s.size,
          modified_at: s.mtime.toISOString(),
          fresh: startedAt > 0 && s.mtimeMs >= startedAt,
        });
      }
    }
    await walk("", 0);
    files.sort((a, b) => Number(b.fresh) - Number(a.fresh) || b.modified_at.localeCompare(a.modified_at));
    res.json({ files });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
