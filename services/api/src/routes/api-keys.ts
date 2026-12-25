import { Router } from "express";
import { UUID_REGEX } from "../lib/validation.js";
import { createApiKey, listApiKeys, revokeApiKey } from "../lib/security/api-keys.js";
import { logEvent } from "../lib/observability/logger.js";

// API-key management. Mounted BEHIND authMiddleware: only an authenticated
// session (or an existing key) can mint or revoke keys.
const router = Router();

// GET /v1/api-keys - list (prefix + metadata only, never the key).
router.get("/v1/api-keys", async (_req, res) => {
  try {
    res.json({ keys: await listApiKeys() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/api-keys - create. The plaintext key appears ONLY in this response.
router.post("/v1/api-keys", async (req, res) => {
  const name = typeof (req.body as { name?: unknown }).name === "string"
    ? (req.body as { name: string }).name.trim()
    : "";
  if (!name || name.length > 80) {
    res.status(400).json({ error: "name is required (max 80 chars)" });
    return;
  }
  try {
    const { row, plaintext } = await createApiKey(name);
    logEvent("info", "auth", `API key created: ${name}`, { metadata: { api_key_id: row.id } });
    res.status(201).json({
      key: plaintext, // shown once - it is not retrievable again
      id: row.id,
      name: row.name,
      key_prefix: row.key_prefix,
      created_at: row.created_at,
      note: "Store this key now. It is hashed at rest and cannot be shown again.",
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// DELETE /v1/api-keys/:id - revoke.
router.delete("/v1/api-keys/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  try {
    const ok = await revokeApiKey(req.params.id);
    if (!ok) { res.status(404).json({ error: "Not found or already revoked" }); return; }
    logEvent("info", "auth", "API key revoked", { metadata: { api_key_id: req.params.id } });
    res.json({ revoked: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
