/**
 * Media models API - the real image / video / voice generators, with the same
 * enable/favorite controls as text models. Source of truth is the media_models
 * table (migration 123); this exposes it and reports whether each model's
 * provider keys are actually configured.
 */
import { Router } from "express";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";
import { hasRuntimeKey } from "../lib/voice/runtime-keys.js";

const router = Router();

// GEMINI_API_KEY and GOOGLE_API_KEY are interchangeable for Google models.
const KEY_ALIASES: Record<string, string[]> = {
  GEMINI_API_KEY: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  GOOGLE_API_KEY: ["GOOGLE_API_KEY", "GEMINI_API_KEY"],
};

function keyPresent(name: string): boolean {
  const candidates = KEY_ALIASES[name] ?? [name];
  return candidates.some((k) => (process.env[k] ?? "").trim() !== "" || hasRuntimeKey(k));
}

/** A model is usable when every required key (or an alias) is present. */
function isConfigured(requiresEnv: string[]): boolean {
  return requiresEnv.every(keyPresent);
}

interface MediaModelRow {
  id: string;
  modality: string;
  name: string;
  label: string;
  provider: string;
  description: string | null;
  requires_env: string[];
  enabled: boolean;
  favorited: boolean;
  sort: number;
}

const VALID_MODALITIES = new Set(["image", "video", "voice"]);

// GET /v1/media-models?modality= - list media generators with a computed
// `configured` flag (are the provider's keys set?).
router.get("/v1/media-models", async (req, res) => {
  try {
    const modality = typeof req.query.modality === "string" && VALID_MODALITIES.has(req.query.modality)
      ? req.query.modality : undefined;
    const params: unknown[] = [];
    let where = "";
    if (modality) { params.push(modality); where = "WHERE modality = $1"; }
    const result = await query<MediaModelRow>(
      `SELECT id, modality, name, label, provider, description, requires_env, enabled, favorited, sort
       FROM media_models ${where}
       ORDER BY modality, favorited DESC, sort, label`,
      params,
    );
    const models = result.rows.map((m) => ({ ...m, configured: isConfigured(m.requires_env) }));
    // Per-modality counts for the tab badges.
    const by_modality: Record<string, number> = {};
    for (const m of result.rows) by_modality[m.modality] = (by_modality[m.modality] ?? 0) + 1;
    res.json({ models, by_modality });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PATCH /v1/media-models/:id - toggle enabled / favorited.
router.patch("/v1/media-models/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "invalid id" }); return; }
  try {
    const body = (req.body ?? {}) as { enabled?: unknown; favorited?: unknown };
    const sets: string[] = [];
    const values: unknown[] = [];
    if (typeof body.enabled === "boolean") { values.push(body.enabled); sets.push(`enabled = $${values.length}`); }
    if (typeof body.favorited === "boolean") { values.push(body.favorited); sets.push(`favorited = $${values.length}`); }
    if (sets.length === 0) { res.status(400).json({ error: "provide enabled and/or favorited (boolean)" }); return; }
    sets.push("updated_at = now()");
    values.push(req.params.id);
    const result = await query<MediaModelRow>(
      `UPDATE media_models SET ${sets.join(", ")} WHERE id = $${values.length}
       RETURNING id, modality, name, label, provider, description, requires_env, enabled, favorited, sort`,
      values,
    );
    if (result.rows.length === 0) { res.status(404).json({ error: "not found" }); return; }
    res.json({ ...result.rows[0], configured: isConfigured(result.rows[0].requires_env) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
