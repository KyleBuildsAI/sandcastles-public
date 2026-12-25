/**
 * KAIROS routes - alert feed read + acknowledge + per-detector config.
 *
 * Auth: free via the global authMiddleware mounted in index.ts.
 * No additional middleware needed.
 *
 * Config endpoints (Phase 2):
 *   GET    /v1/kairos/config                       list detectors w/ rows + their knobs
 *   PUT    /v1/kairos/config/:detector_id/:key     write one knob (validates first)
 *   DELETE /v1/kairos/config/:detector_id/:key     reset (delete row → const fallback)
 *
 * The list endpoint groups by detector_id so the UI never renders an
 * empty card. validateDetectorConfig is the single PUT-side gate; both
 * PUT and DELETE write a logEvent("info","kairos-config",...) audit
 * line carrying detector_id, key, old (or null on insert), and new.
 */
import { Router, type Request } from "express";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";
import { validateDetectorConfig } from "../lib/kairos/config.js";
import { logEvent } from "../lib/observability/logger.js";

const router = Router();

const MAX_LIMIT = 200;
const ALLOWED_SEVERITIES = new Set(["info", "warn", "critical"]);

const DETECTOR_ID_RE = /^[a-z0-9-]{1,64}$/;
const CONFIG_KEY_RE = /^[a-z0-9_]{1,64}$/;

router.get("/v1/kairos/alerts", async (req, res) => {
  const severity = typeof req.query.severity === "string" ? req.query.severity : "";
  const ackedRaw = typeof req.query.acknowledged === "string" ? req.query.acknowledged : "";
  const acknowledged = ackedRaw === "true" ? true : ackedRaw === "false" ? false : null;

  try {
    const conditions: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (severity && ALLOWED_SEVERITIES.has(severity)) {
      conditions.push(`severity = $${idx++}`);
      params.push(severity);
    }
    if (acknowledged === true) {
      conditions.push(`acknowledged_at IS NOT NULL`);
    } else if (acknowledged === false) {
      conditions.push(`acknowledged_at IS NULL`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const rows = await query(
      `SELECT id, detector_id, dedupe_key, severity, title, body, context,
              first_seen_at, last_seen_at, occurrence_count,
              acknowledged_at, acknowledged_by, resolved_at
         FROM alerts
         ${where}
         ORDER BY last_seen_at DESC
         LIMIT ${MAX_LIMIT}`,
      params,
    );
    res.json({ alerts: rows.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/kairos/alerts/:id/acknowledge", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid alert id" }); return; }
  try {
    const reqUser = (req as Request & { user?: { id?: string; sub?: string; email?: string } }).user;
    const ackedBy = reqUser?.email ?? reqUser?.id ?? reqUser?.sub ?? "system";

    const existing = await query<{ id: string; acknowledged_at: string | null }>(
      `SELECT id, acknowledged_at FROM alerts WHERE id = $1`,
      [req.params.id],
    );
    if (existing.rows.length === 0) { res.status(404).json({ error: "Alert not found" }); return; }
    if (existing.rows[0].acknowledged_at !== null) {
      res.status(409).json({ error: "Alert already acknowledged" });
      return;
    }

    const updated = await query(
      `UPDATE alerts
          SET acknowledged_at = NOW(), acknowledged_by = $1
        WHERE id = $2
        RETURNING *`,
      [ackedBy, req.params.id],
    );
    res.json({ alert: updated.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// ── Config endpoints ──────────────────────────────────────────────────────

interface ConfigRow {
  detector_id: string;
  key: string;
  value: unknown;
  data_type: string;
  description: string | null;
  updated_at: string;
}

/** Group rows by detector_id so the UI iterates only detectors that
 *  actually have configurable knobs. Detectors without rows in
 *  kairos_detector_config never appear here - no empty cards. */
router.get("/v1/kairos/config", async (_req, res) => {
  try {
    const r = await query<ConfigRow>(
      `SELECT detector_id, key, value, data_type, description, updated_at
         FROM kairos_detector_config
        ORDER BY detector_id, key`,
    );
    const grouped = new Map<string, ConfigRow[]>();
    for (const row of r.rows) {
      const list = grouped.get(row.detector_id) ?? [];
      list.push(row);
      grouped.set(row.detector_id, list);
    }
    const detectors = Array.from(grouped.entries()).map(([detector_id, knobs]) => ({
      detector_id,
      knobs,
    }));
    res.json({ detectors });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.put("/v1/kairos/config/:detector_id/:key", async (req, res) => {
  const { detector_id, key } = req.params;
  if (!DETECTOR_ID_RE.test(detector_id)) { res.status(400).json({ error: "Invalid detector_id" }); return; }
  if (!CONFIG_KEY_RE.test(key)) { res.status(400).json({ error: "Invalid key" }); return; }

  const body = (req.body ?? {}) as { value?: unknown };
  if (!("value" in body)) { res.status(400).json({ error: "Body must include 'value'" }); return; }

  const validation = validateDetectorConfig(detector_id, key, body.value);
  if (!validation.ok) { res.status(400).json({ error: validation.error }); return; }

  try {
    const before = await query<{ value: unknown }>(
      `SELECT value FROM kairos_detector_config WHERE detector_id = $1 AND key = $2`,
      [detector_id, key],
    );
    const oldValue = before.rows[0]?.value ?? null;

    // UPSERT so reset → re-edit (DELETE then PUT) round-trips without
    // a 404. data_type is derived from the validated value's runtime
    // type since validateDetectorConfig has already constrained it
    // (all current rules are integer; future rules will broaden this).
    const v = body.value;
    const dataType = typeof v === "boolean" ? "boolean"
      : typeof v === "string" ? "string"
      : typeof v === "number" && Number.isInteger(v) ? "integer"
      : "float";
    const r = await query<ConfigRow>(
      `INSERT INTO kairos_detector_config (detector_id, key, value, data_type, updated_at)
            VALUES ($1, $2, $3::jsonb, $4, NOW())
       ON CONFLICT (detector_id, key) DO UPDATE
            SET value = EXCLUDED.value, updated_at = NOW()
        RETURNING detector_id, key, value, data_type, description, updated_at`,
      [detector_id, key, JSON.stringify(v), dataType],
    );

    const reqUser = (req as Request & { user?: { id?: string; sub?: string; email?: string } }).user;
    const actor = reqUser?.email ?? reqUser?.id ?? reqUser?.sub ?? "system";
    // await: response must not 200 before the audit row commits. Cheap
    // local INSERT (~ms); avoids race conditions in audit verification.
    await logEvent("info", "kairos-config", `${detector_id}.${key} ${JSON.stringify(oldValue)} → ${JSON.stringify(body.value)}`, {
      metadata: { detector_id, key, old: oldValue, new: body.value, actor, action: "update" },
    });

    res.json({ knob: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.delete("/v1/kairos/config/:detector_id/:key", async (req, res) => {
  const { detector_id, key } = req.params;
  if (!DETECTOR_ID_RE.test(detector_id)) { res.status(400).json({ error: "Invalid detector_id" }); return; }
  if (!CONFIG_KEY_RE.test(key)) { res.status(400).json({ error: "Invalid key" }); return; }

  try {
    const r = await query<{ value: unknown }>(
      `DELETE FROM kairos_detector_config
        WHERE detector_id = $1 AND key = $2
        RETURNING value`,
      [detector_id, key],
    );
    if (r.rows.length === 0) { res.status(404).json({ error: `No config row for ${detector_id}.${key}` }); return; }

    const reqUser = (req as Request & { user?: { id?: string; sub?: string; email?: string } }).user;
    const actor = reqUser?.email ?? reqUser?.id ?? reqUser?.sub ?? "system";
    await logEvent("info", "kairos-config", `${detector_id}.${key} reset (was ${JSON.stringify(r.rows[0].value)})`, {
      metadata: { detector_id, key, old: r.rows[0].value, new: null, actor, action: "reset" },
    });

    res.status(204).end();
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
