/**
 * Autofill memory API - the smart, self-learning store behind the computer-use
 * form filler. The agent calls /lookup per field (fills only known values),
 * /memory to auto-save new fills, and /feedback carries thumbs-down corrections
 * that rewrite the agent's instruction policy.
 */
import { Router } from "express";
import { UUID_REGEX } from "../lib/validation.js";
import {
  lookupFill, saveFill, listFills, deleteFill, getPolicy, recordFeedback,
} from "../lib/autofill/memory.js";

const router = Router();

// The full known-fills store (Settings / Apply & Tailor panel).
router.get("/v1/autofill/memory", async (_req, res) => {
  try {
    const [fills, policy] = await Promise.all([listFills(), getPolicy()]);
    res.json({ fills, policy });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// Save / update a known fill (manual add, or the agent auto-learning a new field).
router.post("/v1/autofill/memory", async (req, res) => {
  const b = (req.body ?? {}) as { label?: string; value?: string; type?: string; source?: string };
  if (!b.label || typeof b.label !== "string" || typeof b.value !== "string") {
    res.status(400).json({ error: "label and value are required" });
    return;
  }
  try {
    const r = await saveFill({ label: b.label.slice(0, 200), value: b.value.slice(0, 2000), type: b.type, source: b.source ?? "user" });
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

router.delete("/v1/autofill/memory/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "invalid id" }); return; }
  try {
    await deleteFill(req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// Look up a value for a field label. Returns { match: null } when nothing is
// confidently known - the agent must then leave it blank / ask (no hallucination).
router.get("/v1/autofill/lookup", async (req, res) => {
  const field = typeof req.query.field === "string" ? req.query.field : "";
  if (!field) { res.status(400).json({ error: "field query param required" }); return; }
  try {
    res.json({ match: await lookupFill(field) });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

router.get("/v1/autofill/policy", async (_req, res) => {
  try {
    res.json({ policy: await getPolicy() });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// Thumbs-down + comment: records the correction, learns the fix, and rewrites
// the agent's instruction policy so the same mistake isn't repeated.
router.post("/v1/autofill/feedback", async (req, res) => {
  const b = (req.body ?? {}) as { label?: string; wrongValue?: string; correctValue?: string; comment?: string };
  if (!b.comment && !b.correctValue) {
    res.status(400).json({ error: "provide a comment describing what went wrong, or a correct value" });
    return;
  }
  try {
    const r = await recordFeedback({
      label: b.label?.slice(0, 200),
      wrongValue: b.wrongValue?.slice(0, 2000),
      correctValue: b.correctValue?.slice(0, 2000),
      comment: b.comment?.slice(0, 2000),
    });
    res.json({ ok: true, ...r });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

export default router;
