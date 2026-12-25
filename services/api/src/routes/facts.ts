import { Router } from "express";
import { query } from "../lib/db.js";
import { generateEmbedding } from "../lib/embeddings.js";
import { getRelatedFacts, getFactGraph } from "../lib/memory/graph.js";
import { UUID_REGEX } from "../lib/validation.js";

const router = Router();


// Graph endpoint MUST be before /:id to avoid "graph" being parsed as UUID
router.get("/v1/facts/graph", async (req, res) => {
  try {
    const projectSlug = req.query.project as string | undefined;
    let projectId: string | undefined;
    if (projectSlug) {
      const p = await query<{ id: string }>("SELECT id FROM projects WHERE slug = $1", [projectSlug]);
      projectId = p.rows[0]?.id;
    }
    const graph = await getFactGraph(projectId);
    res.json(graph);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/facts", async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string || "20", 10), 100);
    const includeSuperseded = req.query.include_superseded === "true";
    const searchQ = req.query.q as string | undefined;
    const subjectFilter = req.query.subject as string | undefined;
    const predicateFilter = req.query.predicate as string | undefined;
    const projectSlug = req.query.project as string | undefined;

    const conditions: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (!includeSuperseded) {
      conditions.push("valid_to IS NULL");
    }

    if (subjectFilter) {
      conditions.push(`subject ILIKE $${idx++}`);
      params.push(`%${subjectFilter}%`);
    }

    if (predicateFilter) {
      conditions.push(`predicate ILIKE $${idx++}`);
      params.push(`%${predicateFilter}%`);
    }

    if (projectSlug) {
      conditions.push(`project_id = (SELECT id FROM projects WHERE slug = $${idx++})`);
      params.push(projectSlug);
    }

    const sourceTaskId = req.query.source_task_id as string | undefined;
    if (sourceTaskId) {
      conditions.push(`source_task_id = $${idx++}`);
      params.push(sourceTaskId);
    }

    let orderClause = "ORDER BY created_at DESC";

    if (searchQ) {
      // facts.embedding is vector(1536) cloud; force cloud so the search vector
      // matches the column (local-first 768 throws a dimension mismatch).
      const embedding = await generateEmbedding(searchQ, { modelOverride: "cloud" });
      if (embedding) {
        const vectorStr = `[${embedding.join(",")}]`;
        params.push(vectorStr);
        orderClause = `ORDER BY embedding <=> $${idx++}::vector`;
      } else {
        conditions.push(`search_vector @@ plainto_tsquery('english', $${idx})`);
        params.push(searchQ);
        orderClause = `ORDER BY ts_rank(search_vector, plainto_tsquery('english', $${idx++})) DESC`;
      }
    }

    params.push(limit);
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const result = await query<{
      id: string; subject: string; predicate: string; object: string;
      confidence: string; valid_from: Date; valid_to: Date | null;
      superseded_by: string | null; source_task_id: string | null; project_id: string | null;
    }>(
      `SELECT id, subject, predicate, object, confidence, valid_from, valid_to, superseded_by, source_task_id, project_id
       FROM facts ${whereClause} ${orderClause} LIMIT $${idx}`,
      params
    );

    const countResult = await query<{ count: string }>(
      `SELECT COUNT(*) as count FROM facts ${whereClause}`,
      params.slice(0, -1)
    );

    res.json({
      facts: result.rows.map((f) => ({ ...f, confidence: Number(f.confidence) })),
      total: parseInt(countResult.rows[0].count, 10),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/facts/:id/related", async (req, res) => {
  const factId = req.params.id;
  if (!UUID_REGEX.test(factId)) { res.status(400).json({ error: "Invalid fact ID" }); return; }
  const depth = Math.min(parseInt(req.query.depth as string || "2", 10), 5);
  try {
    const related = await getRelatedFacts(factId, depth);
    res.json({ related });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Bulk delete facts by source_task_id. Registered BEFORE /:id so the route
// path doesn't collide. Hard-deletes so the facts are genuinely gone, not
// just soft-deleted (users clicking "Delete all from task" expect removal).
router.delete("/v1/facts", async (req, res) => {
  const sourceTaskId = req.query.source_task_id as string | undefined;
  if (!sourceTaskId || !UUID_REGEX.test(sourceTaskId)) {
    res.status(400).json({ error: "source_task_id query param required" });
    return;
  }
  try {
    const result = await query("DELETE FROM facts WHERE source_task_id = $1", [sourceTaskId]);
    res.json({ deleted: (result as { rowCount: number }).rowCount ?? 0 });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.delete("/v1/facts/:id", async (req, res) => {
  const factId = req.params.id;
  if (!UUID_REGEX.test(factId)) {
    res.status(400).json({ error: "Invalid fact ID" });
    return;
  }

  try {
    const result = await query(
      "UPDATE facts SET valid_to = NOW() WHERE id = $1 AND valid_to IS NULL RETURNING id",
      [factId]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: "Fact not found or already deleted" });
      return;
    }
    res.json({ message: "Fact soft-deleted", id: factId });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
