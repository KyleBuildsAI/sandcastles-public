import { Router } from "express";
import { query } from "../lib/db.js";
import { searchSimilar, isEmbeddingEnabled } from "../lib/embeddings.js";

const router = Router();

router.get("/v1/memory/search", async (req, res) => {
  const q = req.query.q as string | undefined;
  if (!q) {
    res.status(400).json({ error: "q query parameter is required" });
    return;
  }

  const limit = Math.min(parseInt(req.query.limit as string || "10", 10), 50);

  try {
    const matches = await searchSimilar("tasks", q, limit);
    const searchMode = isEmbeddingEnabled() ? "vector" : "fulltext";

    if (matches.length === 0) {
      res.json({ results: [], search_mode: searchMode });
      return;
    }

    const ids = matches.map((m) => m.id);
    const scoreMap = new Map(matches.map((m) => [m.id, m.score]));

    const taskResult = await query<{
      id: string;
      input_message: string;
      result: string | null;
      created_at: Date;
    }>(
      `SELECT id, input_message, result, created_at
       FROM tasks WHERE id = ANY($1)`,
      [ids]
    );

    const results = taskResult.rows.map((t) => ({
      task_id: t.id,
      message: t.input_message,
      result: t.result ? t.result.substring(0, 500) : null,
      score: scoreMap.get(t.id) ?? 0,
      created_at: t.created_at,
    }));

    // Sort by score descending
    results.sort((a, b) => b.score - a.score);

    res.json({ results, search_mode: searchMode });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

// --- Core Memory CRUD ---

router.get("/v1/memory/core", async (_req, res) => {
  try {
    const { getCoreMemory } = await import("../lib/memory/core-memory.js");
    const items = await getCoreMemory();
    res.json({ items });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/memory/core", async (req, res) => {
  const { key, value, category } = req.body as { key?: string; value?: string; category?: string };
  if (!key || !value) { res.status(400).json({ error: "key and value are required" }); return; }
  try {
    const { setCoreMemoryBounded } = await import("../lib/memory/core-memory.js");
    // Frozen-snapshot rule: the cache is NOT invalidated.
    // Pipeline: scanner → capacity → write. Block-tier scanner reject
    // returns HTTP 422; capacity reject returns HTTP 409.
    const result = await setCoreMemoryBounded(key, value, category, { writer: "human" });
    if (!result.success) {
      // Scanner reject carries scanner_verdict; distinguish from capacity.
      const isScannerReject = (result as { scanner_verdict?: string }).scanner_verdict === "block";
      res.status(isScannerReject ? 422 : 409).json(result);
      return;
    }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.delete("/v1/memory/core/:key", async (req, res) => {
  try {
    const { deleteCoreMemory, getCoreMemoryLiveState } = await import("../lib/memory/core-memory.js");
    const deleted = await deleteCoreMemory(req.params.key);
    if (!deleted) { res.status(404).json({ error: "Key not found" }); return; }
    const live_state = await getCoreMemoryLiveState();
    res.json({ success: true, action: "delete", target: "core_memory", key: req.params.key, live_state });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/memory/export.md - the whole memory as one portable markdown file.
// OpenClaw keeps memory AS markdown files; this gives the same auditability
// and portability without giving up pgvector as the live store.
router.get("/v1/memory/export.md", async (_req, res) => {
  try {
    const { getCoreMemory } = await import("../lib/memory/core-memory.js");
    const items = await getCoreMemory();
    const facts = await query<{ subject: string; predicate: string; object: string; confidence: number | null; created_at: Date }>(
      `SELECT subject, predicate, object, confidence, created_at FROM facts
       WHERE superseded_by IS NULL AND (valid_to IS NULL OR valid_to > now())
       ORDER BY created_at DESC LIMIT 2000`);

    const lines: string[] = [
      "# SandCastles Memory Export",
      "",
      `Exported ${new Date().toISOString()}`,
      "",
      "## Core memory (always in context)",
      "",
    ];
    const byCat = new Map<string, Array<{ key: string; value: string }>>();
    for (const i of items) {
      const c = i.category || "general";
      if (!byCat.has(c)) byCat.set(c, []);
      byCat.get(c)!.push(i);
    }
    for (const [cat, rows] of [...byCat.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`### ${cat}`, "");
      for (const r of rows) lines.push(`- **${r.key}:** ${r.value}`);
      lines.push("");
    }
    lines.push(`## Facts (${facts.rows.length} current)`, "");
    for (const f of facts.rows) {
      const conf = f.confidence != null ? ` _(confidence ${Number(f.confidence).toFixed(2)})_` : "";
      lines.push(`- ${f.subject} ${f.predicate} ${f.object}${conf}`);
    }
    lines.push("");

    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="sandcastles-memory-${new Date().toISOString().slice(0, 10)}.md"`);
    res.send(lines.join("\n"));
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
