import { Router } from "express";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";
import { chatCompletion } from "../lib/llm.js";

const router = Router();

// ── POST /v1/routing-rules/draft ──────────────────────────────────────────
// Turn a plain-English description into a routing rule. Grounded in the actual
// routing DSL (lib/router.ts) and the enabled models, so a non-developer can
// just say what they want ("send coding questions to a local model") and get a
// ready-to-review rule instead of hand-writing JSON.
const DRAFT_SYSTEM = `You convert a plain-English request into ONE SandCastles routing rule as JSON.

A routing rule = WHEN a request matches a CONDITION, use a given model/tier (the ACTION).

CONDITION keys (all optional; multiple keys = AND. Use the fewest that capture the intent):
- "always": true            → matches every request
- "context": string         → a named situation, one of: "orchestrator", "summarization", "meta-harness-recs", "chat", or another short tag the user names
- "max_input_tokens": number→ matches when the request is at or under this size (use for "short"/"small" requests, e.g. 4000)
- "assistant_tier": "fast" | "balanced" | "frontier"
- "capabilities_required": string[]  → e.g. ["vision"], ["code"], ["reasoning"]
- "prefer_local": true      → matches when local/private mode is available

ACTION keys (set exactly ONE target, plus an optional fallback + a reason):
- "model": "<exact model name from the list>"   OR
- "tier": "fast" | "balanced" | "frontier"      OR
- "use_assistant_tier": true
- "unavailable_fallback": "<model name>"  (optional - used if the primary is offline)
- "reason": "<one short human sentence explaining the rule>"  (always include)

Output ONLY a JSON object (no markdown, no prose):
{ "name": "kebab-case-name", "description": "one friendly sentence a non-developer understands", "priority": <integer 1-1000, lower = checked first; 50 for specific rules, 100 for broad ones>, "condition": {...}, "action": {...} }
Never invent a model name - only use ones from the provided list, or use a tier instead.`;

router.post("/v1/routing-rules/draft", async (req, res) => {
  const prompt = String((req.body as { prompt?: unknown })?.prompt ?? "").trim();
  if (!prompt) { res.status(400).json({ error: "Describe the rule you want." }); return; }
  if (prompt.length > 2000) { res.status(400).json({ error: "Description too long." }); return; }
  try {
    const models = await query<{ name: string; tier: string; provider: string }>(
      "SELECT name, tier, provider FROM model_registry WHERE enabled = true ORDER BY tier, name LIMIT 80",
    );
    const modelList = models.rows.map((m) => `${m.name} (${m.tier}, ${m.provider})`).join("\n");
    const resp = await chatCompletion(
      [
        { role: "system", content: DRAFT_SYSTEM },
        { role: "user", content: `Available models:\n${modelList}\n\nRequest: ${prompt}` },
      ],
      "claude-sonnet",
      { temperature: 0.2, maxTokens: 700, costContext: "routing-rule-draft" },
    );
    let raw = (resp.content ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    let draft: Record<string, unknown>;
    try { draft = JSON.parse(raw) as Record<string, unknown>; }
    catch { res.status(502).json({ error: "The model returned something unexpected. Try rephrasing." }); return; }

    // Validate + sanitize.
    const name = typeof draft.name === "string" && /^[a-z0-9][a-z0-9-]{1,63}$/.test(draft.name) ? draft.name : "new-rule";
    const description = typeof draft.description === "string" ? draft.description.slice(0, 300) : "";
    const priority = Number.isInteger(draft.priority) && (draft.priority as number) >= 1 && (draft.priority as number) <= 1000 ? draft.priority as number : 100;
    const CONDITION_KEYS = new Set(["always", "context", "max_input_tokens", "assistant_tier", "capabilities_required", "prefer_local"]);
    const ACTION_KEYS = new Set(["model", "tier", "use_assistant_tier", "unavailable_fallback", "reason"]);
    const clean = (obj: unknown, allowed: Set<string>): Record<string, unknown> => {
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(obj)) if (allowed.has(k)) out[k] = v;
      return out;
    };
    const condition = clean(draft.condition, CONDITION_KEYS);
    const action = clean(draft.action, ACTION_KEYS);
    // Drop an invented model name; fall back to a tier so the rule is still valid.
    const validNames = new Set(models.rows.map((m) => m.name));
    if (typeof action.model === "string" && !validNames.has(action.model)) { delete action.model; if (!action.tier) action.tier = "balanced"; }
    if (typeof action.unavailable_fallback === "string" && !validNames.has(action.unavailable_fallback)) delete action.unavailable_fallback;
    if (Object.keys(condition).length === 0) condition.always = true;

    res.json({ name, description, priority, condition, action });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});


router.get("/v1/routing-rules", async (_req, res) => {
  try {
    const result = await query<{
      id: string; name: string; description: string | null; priority: number;
      condition: Record<string, unknown>; action: Record<string, unknown>;
      enabled: boolean; created_at: Date; updated_at: Date;
    }>("SELECT id, name, description, priority, condition, action, enabled, created_at, updated_at FROM routing_rules ORDER BY priority ASC");

    res.json({ rules: result.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/routing-rules - create a new routing rule
router.post("/v1/routing-rules", async (req, res) => {
  const { name, description, priority, condition, action } = req.body as {
    name?: string; description?: string; priority?: number;
    condition?: Record<string, unknown>; action?: Record<string, unknown>;
  };
  if (!name) { res.status(400).json({ error: "name is required" }); return; }
  if (priority === undefined) { res.status(400).json({ error: "priority is required" }); return; }
  if (!condition) { res.status(400).json({ error: "condition is required" }); return; }
  if (!action) { res.status(400).json({ error: "action is required" }); return; }
  try {
    const result = await query(
      `INSERT INTO routing_rules (name, description, priority, condition, action, enabled)
       VALUES ($1, $2, $3, $4, $5, true) RETURNING *`,
      [name, description ?? null, priority, JSON.stringify(condition), JSON.stringify(action)],
    );
    res.status(201).json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }); }
});

router.put("/v1/routing-rules/:id", async (req, res) => {
  const ruleId = req.params.id;
  if (!UUID_REGEX.test(ruleId)) {
    res.status(400).json({ error: "Invalid rule ID" });
    return;
  }

  const { priority, condition, action, enabled, description } = req.body as {
    priority?: number; condition?: Record<string, unknown>; action?: Record<string, unknown>;
    enabled?: boolean; description?: string;
  };

  const sets: string[] = [];
  const params: unknown[] = [];
  let idx = 1;

  if (priority !== undefined) { sets.push(`priority = $${idx++}`); params.push(priority); }
  if (condition !== undefined) { sets.push(`condition = $${idx++}`); params.push(JSON.stringify(condition)); }
  if (action !== undefined) { sets.push(`action = $${idx++}`); params.push(JSON.stringify(action)); }
  if (enabled !== undefined) { sets.push(`enabled = $${idx++}`); params.push(enabled); }
  if (description !== undefined) { sets.push(`description = $${idx++}`); params.push(description); }

  if (sets.length === 0) {
    res.status(400).json({ error: "No fields to update" });
    return;
  }

  sets.push(`updated_at = NOW()`);
  params.push(ruleId);

  try {
    const result = await query(
      `UPDATE routing_rules SET ${sets.join(", ")} WHERE id = $${idx} RETURNING *`,
      params
    );

    if (result.rows.length === 0) {
      res.status(404).json({ error: "Rule not found" });
      return;
    }

    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// DELETE a rule - previously rules could only be toggled off, so bad
// AI-drafted rules accumulated with no way to remove them.
router.delete("/v1/routing-rules/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "invalid id" }); return; }
  try {
    await query("DELETE FROM routing_rules WHERE id = $1", [req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

export default router;
