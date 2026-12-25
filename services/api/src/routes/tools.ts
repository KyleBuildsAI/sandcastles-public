import { Router } from "express";
import { query } from "../lib/db.js";
import { executeTool } from "../lib/tools/registry.js";

const router = Router();

// GET /v1/tools - list all tools
router.get("/v1/tools", async (_req, res) => {
  try {
    const result = await query<{ name: string; description: string; enabled: boolean }>(
      "SELECT name, description, enabled FROM tools ORDER BY name"
    );
    res.json({ tools: result.rows });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

// POST /v1/tools/:name/enable - enable a tool
router.post("/v1/tools/:name/enable", async (req, res) => {
  try {
    const result = await query("UPDATE tools SET enabled = true WHERE name = $1 RETURNING name, enabled", [req.params.name]);
    if (result.rows.length === 0) { res.status(404).json({ error: "Tool not found" }); return; }
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
});

// POST /v1/tools/:name/disable - disable a tool
router.post("/v1/tools/:name/disable", async (req, res) => {
  try {
    const result = await query("UPDATE tools SET enabled = false WHERE name = $1 RETURNING name, enabled", [req.params.name]);
    if (result.rows.length === 0) { res.status(404).json({ error: "Tool not found" }); return; }
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
});

// POST /v1/tools/:name/execute - execute a tool directly
router.post("/v1/tools/:name/execute", async (req, res) => {
  const toolName = req.params.name;
  const { input, assistant } = req.body as { input?: Record<string, unknown>; assistant?: string };

  if (!input) {
    res.status(400).json({ error: "input is required" });
    return;
  }

  if (!assistant) {
    res.status(400).json({ error: "assistant slug is required" });
    return;
  }

  try {
    // Look up tool
    const toolResult = await query<{ id: string }>(
      "SELECT id FROM tools WHERE name = $1 AND enabled = true",
      [toolName]
    );
    if (toolResult.rows.length === 0) {
      res.status(404).json({ error: `Tool '${toolName}' not found or disabled` });
      return;
    }

    // Look up assistant
    const assistantResult = await query<{ id: string }>(
      "SELECT id FROM assistants WHERE slug = $1 AND enabled = true",
      [assistant]
    );
    if (assistantResult.rows.length === 0) {
      res.status(404).json({ error: `Assistant '${assistant}' not found` });
      return;
    }

    const result = await executeTool(toolName, input, {
      assistantId: assistantResult.rows[0].id,
      workspaceDir: process.env.WORKSPACE_DIR ?? "/workspace",
    });

    res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

export default router;
