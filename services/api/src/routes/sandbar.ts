/**
 * SandBar Design - generate a complete, self-contained website/app from a
 * prompt. SandCastles' own build surface: one LLM call returns a full HTML
 * document that the dashboard renders in a live preview.
 *
 * Generation is ASYNC: a full build can take minutes (up to 16k output
 * tokens), which exceeds the browser's fetch timeout and used to fail as
 * "Failed to fetch". So POST creates a row immediately and returns its id;
 * the LLM fills it in the background; the dashboard polls GET /designs/:id.
 * Every row is durable history, tagged with a category.
 */
import { Router } from "express";
import { chatCompletion } from "../lib/llm.js";
import { query } from "../lib/db.js";
import { logEvent } from "../lib/observability/logger.js";
import { UUID_REGEX } from "../lib/validation.js";

const router = Router();

export const SANDBAR_CATEGORIES = ["website", "app", "deck", "component", "email", "game", "other"] as const;
const CATEGORY_SET = new Set<string>(SANDBAR_CATEGORIES);

const SYSTEM = `You are an elite product designer and front-end engineer at SandCastles. Given a request, generate a COMPLETE, self-contained, responsive HTML document that implements it beautifully.

Rules:
- Output ONLY the HTML document, starting with <!doctype html>. No explanation, no commentary, no markdown code fences.
- Everything inline: ALL CSS in a single <style> tag and ALL JS in a <script> tag. NO external resources, CDNs, web fonts, or remote images. Use system font stacks, CSS gradients, inline SVG, and emoji for imagery.
- Design quality bar: modern, polished, production-grade. Strong typographic hierarchy, generous whitespace, a cohesive color system, subtle depth/shadows, tasteful motion, and a fully responsive layout (great on mobile and desktop).
- Make it genuinely interactive where it helps: working navigation, tabs, accordions, forms with validation, and small JS behaviors.
- Semantic, accessible HTML (labels, alt text, focus states, sufficient contrast).
- If the user names a brand, mood, or color, honor it. Otherwise choose a confident, coherent aesthetic.`;

function normalizeCategory(v: unknown): string {
  const c = typeof v === "string" ? v.toLowerCase().trim() : "";
  return CATEGORY_SET.has(c) ? c : "other";
}

/**
 * Runs the actual generation and writes the terminal state back to the row.
 * Fire-and-forget from the route; never throws to the caller. Any failure
 * (including a bad/empty model response) lands as status='error' on the row.
 */
async function runGeneration(id: string, prompt: string, model: string | undefined, refine: boolean, currentHtml: string): Promise<void> {
  const userContent = refine && currentHtml
    ? `Here is the current HTML document:\n\n${currentHtml.slice(0, 60000)}\n\n---\n\nApply this change and return the FULL updated document: ${prompt}`
    : prompt;
  try {
    const resp = await chatCompletion(
      [{ role: "system", content: SYSTEM }, { role: "user", content: userContent }],
      model,
      { temperature: 0.7, maxTokens: 16000, costContext: "sandbar-design" },
    );
    let html = (resp.content ?? "").trim();
    html = html.replace(/^```(?:html)?\s*/i, "").replace(/\s*```$/, "").trim();
    if (!/<(?:!doctype|html|body|main|section|div|header)/i.test(html)) {
      await query(
        `UPDATE sandbar_designs SET status = 'error', error = $2, updated_at = now() WHERE id = $1`,
        [id, "The model did not return an HTML page. Try again or pick a different model."],
      );
      return;
    }
    await query(
      `UPDATE sandbar_designs SET status = 'done', html = $2, error = NULL, updated_at = now() WHERE id = $1`,
      [id, html],
    );
    logEvent("info", "sandbar", `Design ${id} built (${html.length} chars)`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await query(
      `UPDATE sandbar_designs SET status = 'error', error = $2, updated_at = now() WHERE id = $1`,
      [id, msg],
    ).catch(() => {});
    logEvent("warn", "sandbar", `Design ${id} failed: ${msg}`);
  }
}

// POST /v1/sandbar/generate - create a design, kick off generation, return id.
router.post("/v1/sandbar/generate", async (req, res) => {
  const body = (req.body ?? {}) as { prompt?: unknown; model?: unknown; refine?: unknown; current_html?: unknown; category?: unknown; parent_id?: unknown };
  const prompt = String(body.prompt ?? "").trim();
  if (!prompt) { res.status(400).json({ error: "Describe what you want to build." }); return; }
  if (prompt.length > 8000) { res.status(400).json({ error: "Prompt too long (max 8000 chars)." }); return; }
  const model = typeof body.model === "string" && body.model && body.model !== "auto" ? body.model : undefined;
  const refine = Boolean(body.refine);
  const currentHtml = typeof body.current_html === "string" ? body.current_html : "";
  const category = normalizeCategory(body.category);
  const parentId = typeof body.parent_id === "string" && UUID_REGEX.test(body.parent_id) ? body.parent_id : null;

  try {
    const inserted = await query<{ id: string }>(
      `INSERT INTO sandbar_designs (prompt, category, model, status, parent_id)
       VALUES ($1, $2, $3, 'pending', $4) RETURNING id`,
      [prompt.slice(0, 8000), category, model ?? null, parentId],
    );
    const id = inserted.rows[0].id;
    // Fire-and-forget; the row carries the result. Not awaited so the HTTP
    // response returns immediately (no long-request timeout).
    void runGeneration(id, prompt, model, refine, currentHtml).catch((e) => logEvent("error", "sandbar", `generation ${id} crashed: ${e instanceof Error ? e.message : String(e)}`));
    res.status(202).json({ id, status: "pending", category });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// GET /v1/sandbar/designs - history list (no html for payload size). Optional
// ?category= filter and ?limit=.
router.get("/v1/sandbar/designs", async (req, res) => {
  try {
    const category = typeof req.query.category === "string" && CATEGORY_SET.has(req.query.category) ? req.query.category : undefined;
    const limitRaw = parseInt((req.query.limit as string) ?? "60", 10);
    const limit = Math.min(Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 60, 200);
    const params: unknown[] = [];
    let where = "";
    if (category) { params.push(category); where = `WHERE category = $1`; }
    params.push(limit);
    const result = await query(
      `SELECT id, prompt, category, model, status, error, created_at, updated_at,
              (html IS NOT NULL) AS has_html
       FROM sandbar_designs ${where}
       ORDER BY created_at DESC LIMIT $${params.length}`,
      params,
    );
    // Category counts for the filter chips.
    const counts = await query<{ category: string; cnt: string }>(
      `SELECT category, COUNT(*)::text AS cnt FROM sandbar_designs GROUP BY category`,
    );
    const by_category: Record<string, number> = {};
    for (const row of counts.rows) by_category[row.category] = parseInt(row.cnt, 10);
    res.json({ designs: result.rows, categories: SANDBAR_CATEGORIES, by_category });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// GET /v1/sandbar/designs/:id - full row incl. html (poll target).
router.get("/v1/sandbar/designs/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "invalid id" }); return; }
  try {
    const r = await query(`SELECT * FROM sandbar_designs WHERE id = $1`, [req.params.id]);
    if (r.rows.length === 0) { res.status(404).json({ error: "not found" }); return; }
    res.json({ design: r.rows[0] });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// DELETE /v1/sandbar/designs/:id
router.delete("/v1/sandbar/designs/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "invalid id" }); return; }
  try {
    const r = await query(`DELETE FROM sandbar_designs WHERE id = $1`, [req.params.id]);
    if (((r as { rowCount: number }).rowCount ?? 0) === 0) { res.status(404).json({ error: "not found" }); return; }
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

/**
 * Fail any generation left 'pending' after a restart (its in-process runner
 * was lost). Called once at startup so the history never shows a build stuck
 * forever. A 15-minute cutoff safely clears the runner is gone.
 */
export async function sweepStuckSandbarDesigns(): Promise<void> {
  try {
    const r = await query(
      `UPDATE sandbar_designs SET status = 'error', error = 'Build was interrupted (service restarted). Try again.', updated_at = now()
       WHERE status = 'pending' AND created_at < now() - interval '15 minutes'`,
    );
    const n = (r as { rowCount: number }).rowCount ?? 0;
    if (n > 0) logEvent("info", "sandbar", `Swept ${n} stuck pending design(s) on startup`);
  } catch { /* best-effort */ }
}

export default router;
