import { Router } from "express";
import { query } from "../lib/db.js";
import { buildEvolution } from "../lib/evolution/aggregate.js";

const router = Router();

// GET /v1/evolution - the full self-improvement dashboard payload: metrics +
// trends + the system's own pending improvement recommendations.
router.get("/v1/evolution", async (_req, res) => {
  try {
    const data = await buildEvolution();

    // The meta-harness is SandCastles' self-improvement engine; its pending
    // changes are concrete "set this up to improve X" suggestions.
    const rec = await query<{
      id: string; title: string | null; rationale: string | null;
      category: string | null; severity: string | null; risk_level: string | null; action: string | null;
    }>(
      `SELECT id, title, rationale, category, severity, risk_level, action
         FROM meta_harness_changes
        WHERE status = 'pending'
        ORDER BY CASE severity WHEN 'critical' THEN 0 WHEN 'warn' THEN 1 ELSE 2 END, created_at DESC
        LIMIT 24`,
    ).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));

    // Merge: deterministic gap-scan findings first (live state), then the
    // meta-harness's LLM-derived pending recommendations. Both are tagged so
    // the UI can show where each suggestion came from.
    const gapRows = (data.gaps as Array<{ title: string; rationale: string; category: string }> | undefined) ?? [];
    const suggestions = [
      ...gapRows.map((g, i) => ({ id: `gap-${i}`, ...g, severity: null, risk_level: null, action: null, source: "gap-scan" })),
      ...rec.rows.map((r) => ({ ...r, source: "meta-harness" })),
    ];
    delete (data as Record<string, unknown>).gaps;
    res.json({ ...data, suggestions });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
