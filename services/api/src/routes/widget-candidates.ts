import { Router } from "express";
import { UUID_REGEX } from "../lib/validation.js";
import { query } from "../lib/db.js";
import {
  generateWidgetCandidate,
  reviseWidget,
  approveWidgetCandidate,
  rejectWidgetCandidate,
} from "../lib/widgets/synthesizer.js";
import { renderWidgetHtml } from "../lib/widgets/render.js";
import { privilegedCapabilityNames } from "../lib/widgets/capabilities.js";
import type { WidgetManifest } from "../types/index.js";

// NOTE: this router MUST be mounted before widgetRoutes in index.ts so that
// /v1/widgets/synthesize and /v1/widgets/candidates are not shadowed by the
// /v1/widgets/:idOrSlug handler in routes/widgets.ts.
const router = Router();

// Turn a raw model/gateway failure into one clean sentence a person can act on.
// The underlying (often huge JSON) error is still logged server-side; only this
// friendly text is returned to the UI.
function humanizeWidgetError(raw: string): string {
  const s = raw.toLowerCase();
  if (s.includes("unsupportedparamserror") || s.includes("tool calling without") || s.includes("modify_params")) {
    return "The selected model can't build widgets. Switch Model to “Auto”, or pick a Claude or GPT model, and try again.";
  }
  if (s.includes("rate limit") || s.includes("429")) {
    return "The model provider is busy right now (rate limited). Give it a moment and try again.";
  }
  if (s.includes("timeout") || s.includes("timed out")) {
    return "The model took too long to respond. Try again, or pick a faster model.";
  }
  if (s.includes("invalid model") || s.includes("model not found") || s.includes("available model group fallbacks=none")) {
    return "That model isn't available right now. Switch Model to “Auto” or choose a different one.";
  }
  if (s.includes("malformed json") || s.includes("truncated")) {
    return "The model's response came back incomplete. Try a simpler instruction or a different model.";
  }
  if (s.includes("litellm request failed") || s.includes("\"code\":\"400\"") || s.includes("400)")) {
    return "The model rejected the request. Switch Model to “Auto” or try a different model.";
  }
  // Short, already-clean messages pass through; anything long/JSON-ish is generalized.
  if (raw.length <= 160 && !raw.includes("{") && !raw.includes("litellm")) return raw;
  return "Something went wrong building the widget. Please try again, or switch the model.";
}

// POST /v1/widgets/synthesize - author a Tier A widget from a prompt
router.post("/v1/widgets/synthesize", async (req, res) => {
  try {
    const { prompt, model } = req.body as { prompt?: string; model?: string };
    if (typeof prompt !== "string" || prompt.trim() === "") {
      res.status(400).json({ error: "prompt is required" });
      return;
    }
    const out = await generateWidgetCandidate(prompt, { model });
    res.status(201).json(out);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: humanizeWidgetError(raw), detail: raw });
  }
});

// POST /v1/widgets/:idOrSlug/revise - revise an existing widget by instruction.
// Creates a kind='revise' candidate seeded from the widget; it runs the same
// self-test and flows through the same approval gate (approve overwrites the
// widget in place + bumps version). Mounted here (before routes/widgets.ts) so
// it is templated on the synth handler; widgets.ts has no /revise route.
router.post("/v1/widgets/:idOrSlug/revise", async (req, res) => {
  try {
    const { instructions, model } = req.body as { instructions?: string; model?: string };
    if (typeof instructions !== "string" || instructions.trim() === "") {
      res.status(400).json({ error: "instructions are required" });
      return;
    }
    const out = await reviseWidget(req.params.idOrSlug, instructions, { model });
    res.status(201).json(out);
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: humanizeWidgetError(raw), detail: raw });
  }
});

// GET /v1/widgets/:idOrSlug/revisions - revision history for a widget: every
// kind='revise' candidate targeting it, newest first, with the instruction that
// drove it and where it landed (pending / approved / rejected).
router.get("/v1/widgets/:idOrSlug/revisions", async (req, res) => {
  try {
    const w = await query<{ id: string; version: number }>(
      "SELECT id, version FROM widgets WHERE slug = $1 OR id::text = $1 LIMIT 1",
      [req.params.idOrSlug],
    );
    if (w.rows.length === 0) { res.status(404).json({ error: "widget not found" }); return; }
    const revs = await query(
      `SELECT id, source_prompt, status, test_passed, name, created_at
       FROM widget_candidates
       WHERE parent_widget_id = $1 AND kind = 'revise'
       ORDER BY created_at DESC
       LIMIT 50`,
      [w.rows[0].id],
    );
    res.json({ version: w.rows[0].version, revisions: revs.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/widgets/candidates?status= - list candidates (projection)
router.get("/v1/widgets/candidates", async (req, res) => {
  try {
    const status = typeof req.query.status === "string" ? req.query.status : null;
    const result = await query(
      `SELECT id, name, slug, description, tier, status, test_passed, test_results, source_prompt, created_at
       FROM widget_candidates
       WHERE ($1::text IS NULL OR status = $1)
       ORDER BY created_at DESC
       LIMIT 100`,
      [status]
    );
    res.json({ candidates: result.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/widgets/candidates/:id - full detail + a preview rendered against initial_state
router.get("/v1/widgets/candidates/:id", async (req, res) => {
  try {
    if (!UUID_REGEX.test(req.params.id)) {
      res.status(400).json({ error: "invalid candidate id" });
      return;
    }
    const result = await query<{ ui_html: string; initial_state: Record<string, unknown>; manifest: WidgetManifest }>(
      "SELECT * FROM widget_candidates WHERE id = $1",
      [req.params.id]
    );
    if (result.rows.length === 0) {
      res.status(404).json({ error: "widget candidate not found" });
      return;
    }
    const cand = result.rows[0];
    const rendered_html = renderWidgetHtml(cand.ui_html, { data: cand.initial_state });
    const privileged_capabilities = privilegedCapabilityNames(cand.manifest);
    res.json({ ...cand, rendered_html, privileged_capabilities });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/widgets/candidates/:id/approve - materialize into a real widget
router.post("/v1/widgets/candidates/:id/approve", async (req, res) => {
  try {
    if (!UUID_REGEX.test(req.params.id)) {
      res.status(400).json({ error: "invalid candidate id" });
      return;
    }
    const approvePrivileged = (req.body as { approve_privileged?: boolean })?.approve_privileged === true;
    const out = await approveWidgetCandidate(req.params.id, approvePrivileged);
    res.json({ status: "approved", ...out });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/widgets/candidates/:id/reject
router.post("/v1/widgets/candidates/:id/reject", async (req, res) => {
  try {
    if (!UUID_REGEX.test(req.params.id)) {
      res.status(400).json({ error: "invalid candidate id" });
      return;
    }
    const reason = (req.body as { reason?: string })?.reason;
    await rejectWidgetCandidate(req.params.id, reason);
    res.json({ status: "rejected" });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
