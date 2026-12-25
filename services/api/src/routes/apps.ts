/**
 * App Hub - user-managed launchpad tiles. Each row is one launchable "app":
 *   external → open `url` in a new tab
 *   internal → navigate to dashboard `route`
 *   widget   → launch built widget `ref_id` (widgets.id) in the in-app runtime
 *   build    → launch SandBar design `ref_id` (sandbar_designs.id) HTML
 * Backed by the `apps` table (migrate-124-apps).
 */
import { Router } from "express";
import { query } from "../lib/db.js";

const router = Router();

interface AppRow {
  id: string;
  name: string;
  description: string | null;
  category: string;
  kind: string;
  url: string | null;
  route: string | null;
  ref_id: string | null;
  icon: string | null;
  color: string | null;
  favorite: boolean;
  sort_order: number;
  open_count: number;
  last_opened_at: string | null;
  created_at: string;
  updated_at: string;
}

const KINDS = new Set(["external", "internal", "widget", "build"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

// GET /v1/apps - every tile, favorites first, then manual order, then recency.
router.get("/v1/apps", async (_req, res) => {
  try {
    const r = await query<AppRow>(
      `SELECT * FROM apps
       ORDER BY favorite DESC, sort_order ASC, last_opened_at DESC NULLS LAST, created_at ASC`,
    );
    res.json({ apps: r.rows });
  } catch (err) {
    res.status(500).json({ error: msg(err) });
  }
});

// GET /v1/apps/sources - launchable things you can add: your enabled widgets and
// your finished SandBar builds. Powers the "Suggested" row + Add-app pickers.
// Declared before the /:id routes so the literal path always wins.
router.get("/v1/apps/sources", async (_req, res) => {
  try {
    const [widgets, builds] = await Promise.all([
      query<{ id: string; name: string; slug: string }>(
        "SELECT id, name, slug FROM widgets WHERE enabled = true ORDER BY updated_at DESC LIMIT 100",
      ),
      query<{ id: string; prompt: string; category: string }>(
        "SELECT id, prompt, category FROM sandbar_designs WHERE status = 'done' AND html IS NOT NULL ORDER BY created_at DESC LIMIT 100",
      ),
    ]);
    res.json({ widgets: widgets.rows, builds: builds.rows });
  } catch (err) {
    res.status(500).json({ error: msg(err) });
  }
});

// POST /v1/apps - create a tile.
router.post("/v1/apps", async (req, res) => {
  const b = req.body as Partial<AppRow>;
  const name = typeof b.name === "string" ? b.name.trim() : "";
  const kind = typeof b.kind === "string" ? b.kind : "external";

  if (!name) { res.status(400).json({ error: "name is required" }); return; }
  if (!KINDS.has(kind)) { res.status(400).json({ error: "invalid kind" }); return; }

  // Per-kind target validation.
  if (kind === "external") {
    if (!b.url || !/^https?:\/\//i.test(b.url)) { res.status(400).json({ error: "external apps need an http(s) url" }); return; }
  } else if (kind === "internal") {
    if (!b.route || !b.route.startsWith("/") || b.route.startsWith("//")) { res.status(400).json({ error: "internal apps need a dashboard route like /terminal" }); return; }
  } else {
    if (!b.ref_id || !UUID_RE.test(b.ref_id)) { res.status(400).json({ error: "widget/build apps need a valid ref_id" }); return; }
  }

  try {
    const r = await query<AppRow>(
      `INSERT INTO apps (name, description, category, kind, url, route, ref_id, icon, color, favorite, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10,false),COALESCE($11,0))
       RETURNING *`,
      [
        name, b.description ?? null, b.category || "Other", kind,
        kind === "external" ? b.url : null,
        kind === "internal" ? b.route : null,
        (kind === "widget" || kind === "build") ? b.ref_id : null,
        b.icon ?? null, b.color ?? null, b.favorite ?? false, b.sort_order ?? 0,
      ],
    );
    res.status(201).json({ app: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: msg(err) });
  }
});

// PUT /v1/apps/:id - patch a whitelisted set of fields (edit, favorite, reorder).
router.put("/v1/apps/:id", async (req, res) => {
  const b = req.body as Record<string, unknown>;
  const allowed = ["name", "description", "category", "icon", "color", "favorite", "sort_order", "url", "route"];
  const sets: string[] = [];
  const vals: unknown[] = [];
  let i = 1;
  for (const k of allowed) {
    if (k in b) { sets.push(`${k} = $${i++}`); vals.push(b[k]); }
  }
  if (sets.length === 0) { res.status(400).json({ error: "no updatable fields provided" }); return; }
  sets.push("updated_at = now()");
  vals.push(req.params.id);

  try {
    const r = await query<AppRow>(`UPDATE apps SET ${sets.join(", ")} WHERE id = $${i} RETURNING *`, vals);
    if (r.rows.length === 0) { res.status(404).json({ error: "App not found" }); return; }
    res.json({ app: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: msg(err) });
  }
});

// DELETE /v1/apps/:id
router.delete("/v1/apps/:id", async (req, res) => {
  try {
    const r = await query("DELETE FROM apps WHERE id = $1", [req.params.id]);
    res.json({ ok: true, deleted: r.rowCount ?? 0 });
  } catch (err) {
    res.status(500).json({ error: msg(err) });
  }
});

// POST /v1/apps/:id/open - record a launch (open_count + last_opened_at) for
// recents/usage ordering. Returns the updated row.
router.post("/v1/apps/:id/open", async (req, res) => {
  try {
    const r = await query<AppRow>(
      "UPDATE apps SET open_count = open_count + 1, last_opened_at = now() WHERE id = $1 RETURNING *",
      [req.params.id],
    );
    if (r.rows.length === 0) { res.status(404).json({ error: "App not found" }); return; }
    res.json({ app: r.rows[0] });
  } catch (err) {
    res.status(500).json({ error: msg(err) });
  }
});

export default router;
