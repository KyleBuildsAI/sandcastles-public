import { Router } from "express";
import { query } from "../lib/db.js";
import { logEvent } from "../lib/observability/logger.js";

const router = Router();

// POST /v1/errors/client - client-side error capture. The dashboard's
// ErrorBoundary and global window handlers report unhandled UI errors here.
// They're written to log_entries as component "frontend", level "error", which
// the meta-harness self-improvement scan already reads (it groups recurring
// error rows and asks the model how to fix them) - so a UI crash automatically
// becomes a signal the system tries to improve away.
router.post("/v1/errors/client", async (req, res) => {
  try {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const message = String(b.message ?? "").trim().slice(0, 500);
    if (!message) { res.status(400).json({ error: "message required" }); return; }
    await logEvent("error", "frontend", message, {
      metadata: {
        source: typeof b.source === "string" ? b.source.slice(0, 40) : "react",
        url: typeof b.url === "string" ? b.url.slice(0, 300) : null,
        stack: typeof b.stack === "string" ? b.stack.slice(0, 4000) : null,
        component_stack: typeof b.componentStack === "string" ? b.componentStack.slice(0, 4000) : null,
        user_agent: String(req.headers["user-agent"] ?? "").slice(0, 300),
      },
    });
    res.status(204).end();
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// GET /v1/errors/client - recent frontend errors, grouped by message (for
// visibility and a future UI). Same source the meta-harness scan reads.
router.get("/v1/errors/client", async (_req, res) => {
  try {
    const result = await query<{ message: string; occurrences: number; last_seen: Date; first_seen: Date }>(
      `SELECT message, COUNT(*)::int AS occurrences, MAX(created_at) AS last_seen, MIN(created_at) AS first_seen
         FROM log_entries
        WHERE component = 'frontend' AND level = 'error' AND created_at > NOW() - interval '30 days'
        GROUP BY message ORDER BY MAX(created_at) DESC LIMIT 100`,
    );
    res.json({ errors: result.rows });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// GET /v1/logs/components - distinct components with counts (registered first
// so it can't be shadowed by anything more dynamic added later).
router.get("/v1/logs/components", async (_req, res) => {
  try {
    const result = await query<{ component: string; count: string }>(
      `SELECT component, COUNT(*)::text AS count
       FROM log_entries
       GROUP BY component
       ORDER BY component`
    );
    res.json({
      components: result.rows.map((r) => ({
        name: r.component,
        count: parseInt(r.count, 10),
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/logs", async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string || "50", 10), 200);
    const offset = parseInt(req.query.offset as string || "0", 10);

    const conditions: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (req.query.level) {
      conditions.push(`level = $${idx++}`);
      params.push(req.query.level);
    }
    if (req.query.component) {
      conditions.push(`component = $${idx++}`);
      params.push(req.query.component);
    }
    if (req.query.task_id) {
      conditions.push(`task_id = $${idx++}`);
      params.push(req.query.task_id);
    }
    if (req.query.from) {
      conditions.push(`created_at >= $${idx++}`);
      params.push(req.query.from);
    }
    if (req.query.to) {
      conditions.push(`created_at <= $${idx++}`);
      params.push(req.query.to);
    }
    if (req.query.q) {
      conditions.push(`message ILIKE $${idx++}`);
      params.push(`%${req.query.q}%`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const countResult = await query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM log_entries ${where}`,
      params
    );

    params.push(limit, offset);
    const entries = await query<{
      id: string; level: string; component: string; message: string;
      task_id: string | null; subtask_id: string | null;
      metadata: Record<string, unknown>; created_at: Date;
    }>(
      `SELECT id, level, component, message, task_id, subtask_id, metadata, created_at
       FROM log_entries ${where}
       ORDER BY created_at DESC
       LIMIT $${idx++} OFFSET $${idx++}`,
      params
    );

    res.json({
      entries: entries.rows,
      total: parseInt(countResult.rows[0].count, 10),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
