import { Router } from "express";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";

const router = Router();

interface Drawing {
  id: string; name: string; slug: string; description: string | null;
  elements: unknown; app_state: unknown; files: unknown; thumbnail: string | null;
  project_id: string | null; archived_at: string | null; created_at: string; updated_at: string;
}

// List drawings. `?filter=active` (default) hides archived drawings, `archived`
// shows only archived ones, `all` returns everything. Archived rows sort by
// when they were archived; active rows by when they were last edited.
router.get("/v1/drawings", async (req, res) => {
  const filter = req.query.filter === "archived" ? "archived"
    : req.query.filter === "all" ? "all" : "active";
  const where = filter === "active" ? "WHERE d.archived_at IS NULL"
    : filter === "archived" ? "WHERE d.archived_at IS NOT NULL" : "";
  const order = filter === "archived" ? "ORDER BY d.archived_at DESC" : "ORDER BY d.updated_at DESC";
  try {
    const result = await query<Drawing & { element_count: string }>(
      `SELECT d.id, d.name, d.slug, d.description, d.thumbnail, d.archived_at, d.created_at, d.updated_at,
              jsonb_array_length(d.elements) AS element_count
       FROM drawings d ${where} ${order}`
    );
    res.json({
      drawings: result.rows.map((d) => ({
        ...d,
        element_count: parseInt(d.element_count as unknown as string, 10),
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/drawings/:idOrSlug", async (req, res) => {
  const param = req.params.idOrSlug;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const result = await query<Drawing>(`SELECT * FROM drawings WHERE ${col} = $1`, [param]);
    if (result.rows.length === 0) { res.status(404).json({ error: "Drawing not found" }); return; }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/drawings", async (req, res) => {
  const { name, slug, description, elements, app_state, files, thumbnail } = req.body as Partial<Drawing>;
  if (!name || !slug) { res.status(400).json({ error: "name and slug are required" }); return; }
  try {
    const result = await query<Drawing>(
      `INSERT INTO drawings (name, slug, description, elements, app_state, files, thumbnail)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [
        name, slug, description ?? null,
        JSON.stringify(elements ?? []),
        JSON.stringify(app_state ?? {}),
        JSON.stringify(files ?? {}),
        thumbnail ?? null,
      ]
    );
    res.status(201).json(result.rows[0]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("duplicate") || msg.includes("unique")) {
      res.status(409).json({ error: "A drawing with this slug already exists" });
      return;
    }
    res.status(500).json({ error: msg });
  }
});

router.put("/v1/drawings/:idOrSlug", async (req, res) => {
  const param = req.params.idOrSlug;
  const body = req.body as Partial<Drawing>;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const sets: string[] = ["updated_at = NOW()"];
    const params: unknown[] = [];
    let idx = 1;

    if (body.name !== undefined) { sets.push(`name = $${idx++}`); params.push(body.name); }
    if (body.description !== undefined) { sets.push(`description = $${idx++}`); params.push(body.description); }
    if (body.elements !== undefined) { sets.push(`elements = $${idx++}`); params.push(JSON.stringify(body.elements)); }
    if (body.app_state !== undefined) { sets.push(`app_state = $${idx++}`); params.push(JSON.stringify(body.app_state)); }
    if (body.files !== undefined) { sets.push(`files = $${idx++}`); params.push(JSON.stringify(body.files)); }
    if (body.thumbnail !== undefined) { sets.push(`thumbnail = $${idx++}`); params.push(body.thumbnail); }

    params.push(param);
    const result = await query<Drawing>(
      `UPDATE drawings SET ${sets.join(", ")} WHERE ${col} = $${idx} RETURNING *`,
      params
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Drawing not found" }); return; }
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.delete("/v1/drawings/:idOrSlug", async (req, res) => {
  const param = req.params.idOrSlug;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const result = await query(`DELETE FROM drawings WHERE ${col} = $1 RETURNING id`, [param]);
    if (result.rows.length === 0) { res.status(404).json({ error: "Drawing not found" }); return; }
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Archive (soft-hide) and unarchive (restore). archived_at is the only field
// touched - updated_at is deliberately left alone so "last edited" stays
// meaningful. Both are idempotent: archiving an archived drawing (or restoring
// an active one) is a no-op that still returns the current row.
router.post("/v1/drawings/:idOrSlug/archive", async (req, res) => {
  const param = req.params.idOrSlug;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const result = await query<{ id: string; archived_at: string | null }>(
      `UPDATE drawings SET archived_at = COALESCE(archived_at, NOW()) WHERE ${col} = $1 RETURNING id, archived_at`,
      [param]
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Drawing not found" }); return; }
    res.json({ archived: true, archived_at: result.rows[0].archived_at });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/drawings/:idOrSlug/unarchive", async (req, res) => {
  const param = req.params.idOrSlug;
  try {
    const col = UUID_REGEX.test(param) ? "id" : "slug";
    const result = await query<{ id: string }>(
      `UPDATE drawings SET archived_at = NULL WHERE ${col} = $1 RETURNING id`,
      [param]
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "Drawing not found" }); return; }
    res.json({ archived: false });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// AI-powered diagram generation. The LLM produces Mermaid markdown, which the
// frontend converts to Excalidraw elements via @excalidraw/mermaid-to-excalidraw.
// Mermaid is the right intermediate because LLMs are very good at it and the
// shape-positioning math is handled deterministically by the converter.
const DIAGRAM_SYSTEM_PROMPT = `You are a diagram generation assistant. Your job is to convert a user's natural language description into valid Mermaid syntax.

OUTPUT RULES:
1. Output ONLY a single fenced code block with language tag \`mermaid\`. No prose, no explanation, no preamble.
2. Prefer \`flowchart\` diagrams. The renderer has full visual support for flowcharts only. Use \`sequenceDiagram\` or \`classDiagram\` only if the user explicitly asks for those.
3. For flowcharts, use only these node shapes (others fall back to rectangles in the renderer):
   - Rectangle: A[Label]
   - Rounded: A(Label)
   - Diamond: A{Label}
4. Use \`flowchart TD\` (top-down) by default. Use \`LR\` only when the user explicitly asks for left-to-right or when nodes are clearly sequential and short.
5. Keep node IDs short and unique (A, B, C, or A1, A2, B1).
6. Keep labels under 40 characters. NEVER insert <br>, <br/>, or any HTML tags inside labels - the renderer shows them as literal text. If a label is too long, shorten it instead.
7. Use clear edge labels with |label| syntax when relationships need clarification.
8. Maximum 25 nodes. If the user describes something larger, simplify into logical groupings.
9. NEVER include comments, styling directives, or theme overrides. Just structure.`;

const FEW_SHOTS: Array<{ role: "user" | "assistant"; content: string }> = [
  { role: "user", content: "user login flow" },
  { role: "assistant", content: "```mermaid\nflowchart TD\n    A(Start) --> B[Enter credentials]\n    B --> C{Valid?}\n    C -->|Yes| D[Load dashboard]\n    C -->|No| E[Show error]\n    E --> B\n    D --> F(End)\n```" },
  { role: "user", content: "how a request goes through a load balancer to backend services" },
  { role: "assistant", content: "```mermaid\nflowchart LR\n    A[Client] --> B[Load Balancer]\n    B --> C[Service A]\n    B --> D[Service B]\n    B --> E[Service C]\n    C --> F[(Database)]\n    D --> F\n    E --> F\n```" },
  { role: "user", content: "decision tree for whether to deploy on Friday" },
  { role: "assistant", content: "```mermaid\nflowchart TD\n    A{Is it Friday?} -->|No| B[Deploy normally]\n    A -->|Yes| C{Critical fix?}\n    C -->|Yes| D{Team on call?}\n    C -->|No| E[Wait until Monday]\n    D -->|Yes| F[Deploy with caution]\n    D -->|No| E\n```" },
];

/** Extract Mermaid markdown from an LLM response. Prefers a fenced ```mermaid block,
 * falls back to the entire response with leading/trailing prose stripped. */
function extractMermaid(text: string): string {
  const fenced = text.match(/```(?:mermaid)?\s*\n([\s\S]*?)\n?```/i);
  if (fenced && fenced[1]) return fenced[1].trim();
  // Defensive: strip any prose lines before/after the diagram declaration.
  const trimmed = text.trim();
  const lines = trimmed.split("\n");
  const startIdx = lines.findIndex((l) => /^(flowchart|sequenceDiagram|classDiagram|erDiagram|stateDiagram|mindmap|graph)\b/i.test(l.trim()));
  if (startIdx >= 0) return lines.slice(startIdx).join("\n").trim();
  return trimmed;
}

const DIAGRAM_DEFAULT_MODEL = "claude-sonnet-4-6";

router.post("/v1/drawings/generate", async (req, res) => {
  const { description, retry, model: modelOverride } = req.body as {
    description?: string; retry?: boolean; model?: string
  };
  if (!description || typeof description !== "string" || description.trim().length === 0) {
    res.status(400).json({ error: "description is required" });
    return;
  }
  if (description.length > 500) {
    res.status(400).json({ error: "description too long (max 500 chars)" });
    return;
  }

  // Centralized health-aware guard (lib/model-validation). Rejects
  // unknown / disabled / failed-health models before the LLM call.
  let modelToUse = DIAGRAM_DEFAULT_MODEL;
  if (modelOverride && typeof modelOverride === "string" && modelOverride !== DIAGRAM_DEFAULT_MODEL) {
    const { validateModelForExecution } = await import("../lib/model-validation.js");
    const v = await validateModelForExecution(modelOverride);
    if (!v.ok) { res.status(400).json({ error: v.message, reason: v.reason, details: v.details }); return; }
    modelToUse = modelOverride;
  }

  try {
    const { chatCompletion } = await import("../lib/llm.js");
    const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      { role: "system", content: DIAGRAM_SYSTEM_PROMPT },
      ...FEW_SHOTS,
      { role: "user", content: description.trim() },
    ];
    if (retry) {
      messages.push({
        role: "user",
        content: "The previous Mermaid output failed to parse. Generate again, paying close attention to syntax.",
      });
    }

    const response = await chatCompletion(
      messages,
      modelToUse,
      { costContext: "draw-generate", maxTokens: 2048, temperature: 0.2 }
    );

    const mermaid = extractMermaid(response.content);
    res.json({
      mermaid,
      cost_usd: response.cost_usd,
      tokens: { input: response.input_tokens, output: response.output_tokens },
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
