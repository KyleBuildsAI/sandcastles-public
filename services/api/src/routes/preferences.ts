/**
 * Cross-device preferences. A single JSON blob of the dashboard's settings
 * (theme, appearance, voice/Sandy prefs, nav layout, agent defaults, …) so a
 * change on one device follows the user to every other device and session.
 * The client owns the shape; the server just persists and returns it.
 */
import { Router } from "express";
import { query } from "../lib/db.js";

const router = Router();
const MAX_BYTES = 256 * 1024; // generous cap; settings blobs are small

router.get("/v1/preferences", async (_req, res) => {
  try {
    const r = await query<{ prefs: Record<string, unknown>; updated_at: Date }>(
      `SELECT prefs, updated_at FROM user_preferences WHERE id = 1`);
    const row = r.rows[0];
    res.json({ preferences: row?.prefs ?? {}, updated_at: row?.updated_at ?? null });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// Merge the posted keys into the stored blob (shallow). Sending {} is a no-op;
// a key set to null removes it. This lets the client push just what changed.
router.put("/v1/preferences", async (req, res) => {
  const body = req.body;
  if (body == null || typeof body !== "object" || Array.isArray(body)) {
    res.status(400).json({ error: "preferences must be a JSON object" });
    return;
  }
  const incoming = (body as { preferences?: unknown }).preferences ?? body;
  if (typeof incoming !== "object" || incoming === null || Array.isArray(incoming)) {
    res.status(400).json({ error: "preferences must be a JSON object" });
    return;
  }
  if (JSON.stringify(incoming).length > MAX_BYTES) {
    res.status(413).json({ error: "preferences payload too large" });
    return;
  }
  try {
    // jsonb || merges shallowly; strip keys explicitly set to null.
    const entries = Object.entries(incoming as Record<string, unknown>);
    const toRemove = entries.filter(([, v]) => v === null).map(([k]) => k);
    const toSet = Object.fromEntries(entries.filter(([, v]) => v !== null));
    const r = await query<{ prefs: Record<string, unknown> }>(
      `UPDATE user_preferences
         SET prefs = (prefs || $1::jsonb) - $2::text[], updated_at = now()
       WHERE id = 1
       RETURNING prefs`,
      [JSON.stringify(toSet), toRemove],
    );
    res.json({ preferences: r.rows[0]?.prefs ?? {} });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

export default router;
