import { Router } from "express";
import { query } from "../lib/db.js";
import { approveCandidate, rejectCandidate } from "../lib/autoskill/approver.js";
import { UUID_REGEX } from "../lib/validation.js";

const router = Router();


// GET /v1/autoskill/candidates - list candidates
router.get("/v1/autoskill/candidates", async (req, res) => {
  try {
    const status = (req.query.status as string) ?? "";
    const limit = Math.min(parseInt(req.query.limit as string || "20", 10), 100);
    const offset = parseInt(req.query.offset as string || "0", 10);

    const conditions: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (status) {
      conditions.push(`sc.status = $${idx++}`);
      params.push(status);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    params.push(limit, offset);
    const result = await query<{
      id: string; name: string; slug: string; description: string;
      category: string | null; status: string; test_passed: boolean | null;
      test_results: unknown; created_at: Date;
      task_count: number; pattern_description: string | null;
    }>(
      `SELECT sc.id, sc.name, sc.slug, sc.description, sc.category, sc.status,
              sc.test_passed, sc.test_results, sc.created_at,
              pp.task_count, pp.pattern_description
       FROM skill_candidates sc
       JOIN prompt_patterns pp ON sc.pattern_id = pp.id
       ${where}
       ORDER BY sc.created_at DESC
       LIMIT $${idx++} OFFSET $${idx++}`,
      params
    );

    const countParams = params.slice(0, -2);
    const countWhere = conditions.length > 0
      ? `WHERE ${conditions.map((c, i) => c.replace(`$${i + 1}`, `$${i + 1}`)).join(" AND ")}`
      : "";
    const countResult = await query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM skill_candidates sc ${countWhere}`,
      countParams
    );

    res.json({
      candidates: result.rows.map((r) => ({
        id: r.id,
        name: r.name,
        slug: r.slug,
        description: r.description,
        category: r.category,
        status: r.status,
        test_passed: r.test_passed,
        test_results: r.test_results,
        pattern: {
          task_count: r.task_count,
          pattern_description: r.pattern_description,
        },
        created_at: r.created_at,
      })),
      total: parseInt(countResult.rows[0].count, 10),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/autoskill/candidates/:id - full detail
router.get("/v1/autoskill/candidates/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid candidate ID" });
    return;
  }

  try {
    const result = await query<{
      id: string; name: string; slug: string; description: string;
      category: string | null; instructions: string; required_tools: string[];
      model_tier: string; examples: unknown; yaml_content: string;
      test_results: unknown; test_passed: boolean | null;
      status: string; rejection_reason: string | null; created_at: Date;
      pattern_id: string; task_count: number; pattern_description: string | null;
    }>(
      `SELECT sc.*, pp.task_count, pp.pattern_description
       FROM skill_candidates sc
       JOIN prompt_patterns pp ON sc.pattern_id = pp.id
       WHERE sc.id = $1`,
      [req.params.id]
    );

    if (result.rows.length === 0) {
      res.status(404).json({ error: "Candidate not found" });
      return;
    }

    const r = result.rows[0];
    res.json({
      id: r.id,
      name: r.name,
      slug: r.slug,
      description: r.description,
      category: r.category,
      instructions: r.instructions,
      required_tools: r.required_tools,
      model_tier: r.model_tier,
      examples: r.examples,
      yaml_content: r.yaml_content,
      test_results: r.test_results,
      test_passed: r.test_passed,
      status: r.status,
      rejection_reason: r.rejection_reason,
      pattern: {
        id: r.pattern_id,
        task_count: r.task_count,
        pattern_description: r.pattern_description,
      },
      created_at: r.created_at,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/autoskill/candidates/:id/approve
router.post("/v1/autoskill/candidates/:id/approve", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid candidate ID" });
    return;
  }

  try {
    await approveCandidate(req.params.id);
    res.json({ status: "approved", message: "Skill deployed to library" });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/autoskill/candidates/:id/reject
router.post("/v1/autoskill/candidates/:id/reject", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid candidate ID" });
    return;
  }

  try {
    const reason = (req.body as { reason?: string })?.reason;
    await rejectCandidate(req.params.id, reason);
    res.json({ status: "rejected", message: "Candidate rejected" });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/autoskill/patterns - list patterns
router.get("/v1/autoskill/patterns", async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string || "20", 10), 100);
    const offset = parseInt(req.query.offset as string || "0", 10);

    const result = await query<{
      id: string; pattern_description: string | null; task_count: number;
      status: string; created_at: Date;
    }>(
      "SELECT id, pattern_description, task_count, status, created_at FROM prompt_patterns ORDER BY created_at DESC LIMIT $1 OFFSET $2",
      [limit, offset]
    );

    const countResult = await query<{ count: string }>("SELECT COUNT(*) AS count FROM prompt_patterns");

    res.json({
      patterns: result.rows,
      total: parseInt(countResult.rows[0].count, 10),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/autoskill/patterns/:id/dismiss
router.post("/v1/autoskill/patterns/:id/dismiss", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid pattern ID" });
    return;
  }

  try {
    const result = await query(
      "UPDATE prompt_patterns SET status = 'dismissed', updated_at = NOW() WHERE id = $1",
      [req.params.id]
    );
    if ((result as { rowCount: number }).rowCount === 0) {
      res.status(404).json({ error: "Pattern not found" });
      return;
    }
    res.json({ status: "dismissed" });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
