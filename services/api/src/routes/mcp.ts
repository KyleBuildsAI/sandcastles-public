import { Router } from "express";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";

const router = Router();

const VALID_CATEGORIES = new Set([
  "productivity", "development", "communication", "data", "media",
  "smart-home", "notes", "search", "finance", "devops", "cloud", "ai", "utility",
]);
const VALID_TRANSPORTS = new Set(["stdio", "sse", "http"]);

// GET /v1/mcp/categories - category breakdown (registered before /:id)
router.get("/v1/mcp/categories", async (_req, res) => {
  try {
    const result = await query<{ name: string; count: string }>(
      "SELECT category AS name, COUNT(*) AS count FROM mcp_servers GROUP BY category ORDER BY count DESC"
    );
    res.json({ categories: result.rows.map((r) => ({ name: r.name, count: parseInt(r.count, 10) })) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/mcp - list servers with optional ?category= and ?enabled= filters
router.get("/v1/mcp", async (req, res) => {
  try {
    const conditions: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    const category = req.query.category as string | undefined;
    if (category) {
      conditions.push(`category = $${idx++}`);
      params.push(category);
    }

    const enabled = req.query.enabled as string | undefined;
    if (enabled === "true") {
      conditions.push("enabled = true");
    } else if (enabled === "false") {
      conditions.push("enabled = false");
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const result = await query(
      `SELECT * FROM mcp_servers ${where} ORDER BY category, name`,
      params
    );
    res.json({ servers: result.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/mcp/:id - detail
router.get("/v1/mcp/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) {
    res.status(400).json({ error: "Invalid ID" });
    return;
  }
  try {
    const result = await query("SELECT * FROM mcp_servers WHERE id = $1", [req.params.id]);
    if (result.rows.length === 0) {
      res.status(404).json({ error: "MCP server not found" });
      return;
    }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/mcp/:id/enable
router.post("/v1/mcp/:id/enable", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid ID" }); return; }
  try {
    const result = await query(
      "UPDATE mcp_servers SET enabled = true, status = 'registered', updated_at = NOW() WHERE id = $1 RETURNING *",
      [req.params.id]
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Not found" }); return; }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/mcp/:id/disable
router.post("/v1/mcp/:id/disable", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid ID" }); return; }
  try {
    const result = await query(
      "UPDATE mcp_servers SET enabled = false, status = 'disabled', updated_at = NOW() WHERE id = $1 RETURNING *",
      [req.params.id]
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Not found" }); return; }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/mcp - add a custom server
router.post("/v1/mcp", async (req, res) => {
  const body = req.body as {
    name?: string; description?: string; category?: string; transport?: string;
    install_command?: string; source_url?: string; env_vars?: unknown; config?: unknown;
  };
  if (!body.name || !body.description || !body.install_command) {
    res.status(400).json({ error: "name, description, install_command required" });
    return;
  }
  const cat = body.category ?? "utility";
  if (!VALID_CATEGORIES.has(cat)) {
    res.status(400).json({ error: `Invalid category. Must be one of: ${[...VALID_CATEGORIES].join(", ")}` });
    return;
  }
  const transport = body.transport ?? "stdio";
  if (!VALID_TRANSPORTS.has(transport)) {
    res.status(400).json({ error: "Invalid transport. Must be: stdio, sse, http" });
    return;
  }
  try {
    const result = await query(
      `INSERT INTO mcp_servers (name, description, category, transport, install_command, source_url, env_vars, config)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [body.name, body.description, cat, transport, body.install_command,
       body.source_url ?? null, JSON.stringify(body.env_vars ?? []), JSON.stringify(body.config ?? {})]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("unique") || msg.includes("duplicate")) {
      res.status(409).json({ error: "An MCP server with this name already exists" });
      return;
    }
    res.status(500).json({ error: msg });
  }
});

// DELETE /v1/mcp/:id
router.delete("/v1/mcp/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid ID" }); return; }
  try {
    const result = await query("DELETE FROM mcp_servers WHERE id = $1 RETURNING id", [req.params.id]);
    if (result.rows.length === 0) { res.status(404).json({ error: "Not found" }); return; }
    res.json({ deleted: true, id: req.params.id });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
