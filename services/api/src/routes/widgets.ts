import { Router } from "express";
import crypto from "node:crypto";
import pool, { query } from "../lib/db.js";
import { UUID_REGEX, isValidSlug } from "../lib/validation.js";
import { invokeWidget } from "../lib/tools/widget-invoke.js";
import { asRecord, coerceManifest } from "../lib/widgets/manifest.js";
import { seedWidgetTool } from "../lib/widgets/seed.js";
import { renderWidgetHtml, renderTierCPage } from "../lib/widgets/render.js";
import { mintWidgetToken, verifyWidgetToken } from "../lib/widgets/state-token.js";
import { forbiddenCapabilityNames, privilegedCapabilityNames } from "../lib/widgets/capabilities.js";
import type { ToolContext } from "../lib/tools/registry.js";
import type {
  Widget,
  WidgetInput,
  WidgetListItem,
  WidgetTier,
} from "../types/index.js";

const router = Router();

const WIDGET_TIERS: ReadonlyArray<WidgetTier> = ["A", "B", "C"];

function validateWidgetInput(body: WidgetInput, isCreate: boolean): string | null {
  if (isCreate) {
    if (typeof body.name !== "string" || body.name.trim() === "") return "name is required";
    if (typeof body.slug !== "string" || !isValidSlug(body.slug)) {
      return "slug is required and must match ^[a-z][a-z0-9-]{1,39}$";
    }
    if (body.slug === "preview") {
      return "slug 'preview' is reserved (Studio preview route)";
    }
  } else if (body.slug !== undefined) {
    return "slug cannot be changed after creation";
  }
  if (body.tier !== undefined && !WIDGET_TIERS.includes(body.tier)) {
    return "tier must be 'A', 'B', or 'C'";
  }
  if (body.ui_html !== undefined && typeof body.ui_html !== "string") {
    return "ui_html must be a string";
  }
  if (body.project_id !== undefined && body.project_id !== null && !UUID_REGEX.test(body.project_id)) {
    return "project_id must be a UUID or null";
  }
  return null;
}

async function resolveWidget(idOrSlug: string): Promise<Widget | null> {
  const col = UUID_REGEX.test(idOrSlug) ? "id" : "slug";
  const r = await query<Widget>(`SELECT * FROM widgets WHERE ${col} = $1`, [idOrSlug]);
  return r.rows[0] ?? null;
}

// GET /v1/widgets - list (projection).
//   ?include_disabled=true  also returns soft-deleted (enabled=false) widgets.
//   ?archived=true          returns ONLY archived widgets (the Archived view).
//   ?archived=all           returns both active and archived widgets.
//   default (archived unset) returns only active (archived_at IS NULL) widgets.
router.get("/v1/widgets", async (req, res) => {
  try {
    const includeDisabled = req.query.include_disabled === "true";
    const archived =
      req.query.archived === "true" ? "true" : req.query.archived === "all" ? "all" : "false";
    const result = await query<WidgetListItem>(
      `SELECT id, name, slug, description, tier, enabled, archived_at, project_id, updated_at
       FROM widgets
       WHERE ($1::boolean OR enabled = true)
         AND ($2 = 'all'
              OR ($2 = 'true'  AND archived_at IS NOT NULL)
              OR ($2 = 'false' AND archived_at IS NULL))
       ORDER BY updated_at DESC, name`,
      [includeDisabled, archived]
    );
    res.json({ widgets: result.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/widgets/:idOrSlug - full detail (incl. ui_html, manifest, state)
router.get("/v1/widgets/:idOrSlug", async (req, res) => {
  try {
    const widget = await resolveWidget(req.params.idOrSlug);
    if (!widget) {
      res.status(404).json({ error: "widget not found" });
      return;
    }
    res.json(widget);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/widgets/:idOrSlug/render - detail with ui_html interpolated against
// live state ({{state.x}} placeholders filled, HTML-escaped). Same Widget shape,
// ui_html replaced. The rendered HTML is for the sandbox="" iframe only.
router.get("/v1/widgets/:idOrSlug/render", async (req, res) => {
  try {
    const widget = await resolveWidget(req.params.idOrSlug);
    if (!widget) {
      res.status(404).json({ error: "widget not found" });
      return;
    }
    res.json({ ...widget, ui_html: renderWidgetHtml(widget.ui_html, widget.state) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/widgets/c/:slug - serve a Tier C (interactive) widget's HTML page.
// PUBLIC (whitelisted from auth in lib/auth.ts) because the dashboard loads it in
// a sandbox="allow-scripts" null-origin iframe that cannot send credentials. The
// null origin + the CSP below mean the widget's scripts run but cannot reach the
// dashboard's localStorage/JWT or call /v1 authenticated. Tier C only.
router.get("/v1/widgets/c/:slug", async (req, res) => {
  try {
    const widget = await resolveWidget(req.params.slug);
    if (!widget || !widget.enabled || widget.tier !== "C") {
      res.status(404).type("text/plain").send("Tier C widget not found");
      return;
    }
    res.setHeader(
      // `sandbox allow-scripts` forces an OPAQUE origin even on top-level
      // navigation (not just inside the dashboard's sandboxed iframe), so a
      // lured direct-link click to attacker-authored widget HTML can never run
      // same-origin with the dashboard or reach cookie-authed /v1 endpoints.
      "Content-Security-Policy",
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https: data:; font-src https: data:; connect-src https:; frame-ancestors 'self'; sandbox allow-scripts",
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type("text/html").send(
      renderTierCPage(widget.ui_html, widget.state, {
        raw: widget.manifest?.raw_html === true,
        slug: widget.slug,
        token: mintWidgetToken(widget.slug),
      })
    );
  } catch (err) {
    res.status(500).type("text/plain").send(err instanceof Error ? err.message : String(err));
  }
});

/* ---- Studio preview stash ----
 * The dashboard cannot preview drafts via iframe srcdoc: srcdoc documents
 * INHERIT the dashboard's CSP (script-src 'self'), which blocks every inline
 * script. Instead the Studio POSTs the draft here (authenticated) and loads it
 * from the short-lived stash below, which serves it with the REAL Tier C CSP
 * plus the console-capture preview harness.
 */
const PREVIEW_TTL_MS = 120_000;
const PREVIEW_MAX_ENTRIES = 20;
const PREVIEW_MAX_BYTES = 2 * 1024 * 1024;
const previewStash = new Map<string, { html: string; raw: boolean; exp: number }>();

router.post("/v1/widgets/preview", (req, res) => {
  const body = (req.body ?? {}) as { ui_html?: unknown; raw_html?: unknown };
  if (typeof body.ui_html !== "string") {
    res.status(400).json({ error: "ui_html (string) is required" });
    return;
  }
  if (Buffer.byteLength(body.ui_html, "utf8") > PREVIEW_MAX_BYTES) {
    res.status(413).json({ error: "preview too large (max 2MB)" });
    return;
  }
  const now = Date.now();
  for (const [key, entry] of previewStash) {
    if (entry.exp < now) previewStash.delete(key);
  }
  while (previewStash.size >= PREVIEW_MAX_ENTRIES) {
    const oldest = previewStash.keys().next().value;
    if (oldest === undefined) break;
    previewStash.delete(oldest);
  }
  const id = crypto.randomBytes(16).toString("hex");
  previewStash.set(id, { html: body.ui_html, raw: body.raw_html === true, exp: now + PREVIEW_TTL_MS });
  res.json({ id, expires_in_ms: PREVIEW_TTL_MS });
});

router.get("/v1/widgets/c/preview/:id", (req, res) => {
  const entry = previewStash.get(req.params.id);
  if (!entry || entry.exp < Date.now()) {
    res.status(404).type("text/plain").send("Preview expired");
    return;
  }
  res.setHeader(
    // sandbox allow-scripts: opaque origin even top-level (see /c/:slug note)
    "Content-Security-Policy",
    "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https: data:; font-src https: data:; connect-src https:; frame-ancestors 'self'; sandbox allow-scripts",
  );
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
  res.type("text/html").send(renderTierCPage(entry.html, {}, { raw: entry.raw, preview: true }));
});

/* ---- scoped widget state: the persistence API for sandboxed widget pages ----
 * A Tier C page is null-origin (no cookies, no storage), so these endpoints are
 * public-path but gated by the slug-scoped HMAC token renderTierCPage embeds in
 * the served page (window.SandWidget). CORS is required because a null-origin
 * fetch is always cross-origin. A token only grants access to that one widget's
 * own state.data blob, size- and rate-limited.
 */
const WIDGET_STATE_MAX_BYTES = 64 * 1024;
const WIDGET_STATE_MIN_WRITE_MS = 800;
const widgetStateLastWrite = new Map<string, number>();

/* CORS for these token-authed, null-origin-fetched endpoints is set by a
 * path-scoped middleware ahead of the credentialed dashboard CORS (see
 * index.ts); re-set here so the response carries it even if that ordering
 * changes. */
function setWidgetStateCors(res: import("express").Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, PUT, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Widget-Token");
}

router.get("/v1/widgets/c/:slug/state", async (req, res) => {
  setWidgetStateCors(res);
  try {
    const slug = req.params.slug;
    const token = String(req.headers["x-widget-token"] ?? "");
    if (!verifyWidgetToken(slug, token)) {
      res.status(403).json({ error: "invalid or expired widget token" });
      return;
    }
    const widget = await resolveWidget(slug);
    if (!widget || !widget.enabled || widget.tier !== "C") {
      res.status(404).json({ error: "widget not found" });
      return;
    }
    const data = (widget.state as Record<string, unknown> | null)?.data ?? {};
    res.json({ data });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.put("/v1/widgets/c/:slug/state", async (req, res) => {
  setWidgetStateCors(res);
  try {
    const slug = req.params.slug;
    const token = String(req.headers["x-widget-token"] ?? "");
    if (!verifyWidgetToken(slug, token)) {
      res.status(403).json({ error: "invalid or expired widget token" });
      return;
    }
    const widget = await resolveWidget(slug);
    if (!widget || !widget.enabled || widget.tier !== "C") {
      res.status(404).json({ error: "widget not found" });
      return;
    }
    const body = (req.body ?? {}) as { data?: unknown };
    let serialized: string;
    try {
      serialized = JSON.stringify(body.data === undefined ? null : body.data);
    } catch (err) {
      res.status(400).json({ error: "data must be JSON-serializable" });
      return;
    }
    if (typeof serialized !== "string") {
      res.status(400).json({ error: "data must be JSON-serializable" });
      return;
    }
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes > WIDGET_STATE_MAX_BYTES) {
      res.status(413).json({ error: `state too large: ${bytes} bytes (max ${WIDGET_STATE_MAX_BYTES})` });
      return;
    }
    const now = Date.now();
    const last = widgetStateLastWrite.get(slug) ?? 0;
    if (now - last < WIDGET_STATE_MIN_WRITE_MS) {
      res.status(429).json({ error: "writing too fast", retry_in_ms: WIDGET_STATE_MIN_WRITE_MS - (now - last) });
      return;
    }
    widgetStateLastWrite.set(slug, now);
    await query(
      `UPDATE widgets
         SET state = COALESCE(state, '{}'::jsonb) || jsonb_build_object('data', $1::jsonb),
             updated_at = NOW()
       WHERE slug = $2`,
      [serialized, slug]
    );
    res.json({ ok: true, bytes });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/widgets - create (+ seed the invocation tool)
router.post("/v1/widgets", async (req, res) => {
  try {
    const body = req.body as WidgetInput;
    const validationError = validateWidgetInput(body, true);
    if (validationError) {
      res.status(400).json({ error: validationError });
      return;
    }

    const slug = body.slug!;
    const name = body.name!;
    const tier: WidgetTier = body.tier ?? "A";
    const description = body.description ?? null;
    const uiHtml = body.ui_html ?? "";
    const manifest = coerceManifest(body.manifest, tier);
    const projectId = body.project_id ?? null;

    // Reject forbidden capabilities outright; compute the privileged grant from
    // the explicit request, intersected with the manifest's privileged caps.
    const forbidden = forbiddenCapabilityNames(manifest);
    if (forbidden.length > 0) {
      res.status(400).json({ error: `forbidden capabilities (never allowed for widgets): ${forbidden.join(", ")}` });
      return;
    }
    const requestedPriv = Array.isArray(body.privileged_approved) ? body.privileged_approved : [];
    const grantedPriv = privilegedCapabilityNames(manifest).filter((n) => requestedPriv.includes(n));

    const existing = await query<{ slug: string; enabled: boolean }>(
      "SELECT slug, enabled FROM widgets WHERE slug = $1",
      [slug]
    );

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      let row: Widget;
      if (existing.rows.length > 0 && !existing.rows[0].enabled) {
        // Undelete: a disabled widget with this slug is recreated in place.
        const updated = await client.query<Widget>(
          `UPDATE widgets SET
             name = $1, description = $2, tier = $3, ui_html = $4,
             manifest = $5, project_id = $6, privileged_approved = $7, enabled = true, updated_at = NOW()
           WHERE slug = $8
           RETURNING *`,
          [name, description, tier, uiHtml, JSON.stringify(manifest), projectId, JSON.stringify(grantedPriv), slug]
        );
        row = updated.rows[0];
      } else if (existing.rows.length > 0) {
        await client.query("ROLLBACK");
        res.status(409).json({ error: "Widget with this slug already exists" });
        return;
      } else {
        const inserted = await client.query<Widget>(
          `INSERT INTO widgets (name, slug, description, tier, ui_html, manifest, project_id, privileged_approved, enabled)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)
           RETURNING *`,
          [name, slug, description, tier, uiHtml, JSON.stringify(manifest), projectId, JSON.stringify(grantedPriv)]
        );
        row = inserted.rows[0];
      }
      await seedWidgetTool(client, slug, name, description, manifest);
      await client.query("COMMIT");
      res.status(201).json(row);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PUT /v1/widgets/:idOrSlug - update (+ re-seed the invocation tool)
router.put("/v1/widgets/:idOrSlug", async (req, res) => {
  try {
    const body = req.body as WidgetInput;
    const validationError = validateWidgetInput(body, false);
    if (validationError) {
      res.status(400).json({ error: validationError });
      return;
    }
    const current = await resolveWidget(req.params.idOrSlug);
    if (!current) {
      res.status(404).json({ error: "widget not found" });
      return;
    }

    const name = body.name ?? current.name;
    const tier: WidgetTier = body.tier ?? current.tier;
    const description = body.description !== undefined ? body.description : current.description;
    const uiHtml = body.ui_html ?? current.ui_html;
    const manifest = body.manifest !== undefined ? coerceManifest(body.manifest, tier) : current.manifest;
    const projectId = body.project_id !== undefined ? body.project_id : current.project_id;
    const enabled = body.enabled !== undefined ? body.enabled : current.enabled;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const updated = await client.query<Widget>(
        `UPDATE widgets SET
           name = $1, description = $2, tier = $3, ui_html = $4,
           manifest = $5, project_id = $6, enabled = $7, updated_at = NOW()
         WHERE id = $8
         RETURNING *`,
        [name, description, tier, uiHtml, JSON.stringify(manifest), projectId, enabled, current.id]
      );
      // Keep the tool row in sync (manifest.inputs / description may have changed).
      await seedWidgetTool(client, current.slug, name, description, manifest);
      await client.query(
        "UPDATE tools SET enabled = $1 WHERE name = $2",
        [enabled, `widget_${current.slug}`]
      );
      await client.query("COMMIT");
      res.json(updated.rows[0]);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// DELETE /v1/widgets/:idOrSlug - soft-delete + disable the invocation tool
router.delete("/v1/widgets/:idOrSlug", async (req, res) => {
  try {
    const current = await resolveWidget(req.params.idOrSlug);
    if (!current) {
      res.status(404).json({ error: "widget not found" });
      return;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE widgets SET enabled = false, updated_at = NOW() WHERE id = $1", [current.id]);
      await client.query("UPDATE tools SET enabled = false WHERE name = $1", [`widget_${current.slug}`]);
      await client.query("COMMIT");
      res.json({ ok: true });
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/widgets/:idOrSlug/archive  - shelve a widget: hide it from the
//   default grid while keeping it (and its invocation tool) fully intact and
//   one-click restorable. This is deliberately distinct from DELETE, which
//   disables the widget (enabled=false) and unregisters its tool.
// POST /v1/widgets/:idOrSlug/unarchive - restore an archived widget to the grid.
async function setWidgetArchived(
  idOrSlug: string,
  archived: boolean,
  res: import("express").Response,
): Promise<void> {
  const col = UUID_REGEX.test(idOrSlug) ? "id" : "slug";
  const result = await query<Widget>(
    `UPDATE widgets SET archived_at = ${archived ? "NOW()" : "NULL"}, updated_at = NOW()
     WHERE ${col} = $1
     RETURNING *`,
    [idOrSlug],
  );
  if (result.rows.length === 0) {
    res.status(404).json({ error: "widget not found" });
    return;
  }
  res.json(result.rows[0]);
}

router.post("/v1/widgets/:idOrSlug/archive", async (req, res) => {
  try {
    await setWidgetArchived(req.params.idOrSlug, true, res);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/v1/widgets/:idOrSlug/unarchive", async (req, res) => {
  try {
    await setWidgetArchived(req.params.idOrSlug, false, res);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/widgets/:idOrSlug/projects - projects this widget is bound to
router.get("/v1/widgets/:idOrSlug/projects", async (req, res) => {
  try {
    const widget = await resolveWidget(req.params.idOrSlug);
    if (!widget) {
      res.status(404).json({ error: "widget not found" });
      return;
    }
    const result = await query(
      `SELECT p.id, p.name, p.slug
       FROM projects p
       INNER JOIN project_widgets pw ON pw.project_id = p.id
       WHERE pw.widget_id = $1
       ORDER BY p.name`,
      [widget.id]
    );
    res.json({ projects: result.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PUT /v1/widgets/:idOrSlug/projects - set the full list of bound project IDs
router.put("/v1/widgets/:idOrSlug/projects", async (req, res) => {
  try {
    const { project_ids } = req.body as { project_ids?: string[] };
    if (!Array.isArray(project_ids)) {
      res.status(400).json({ error: "project_ids must be an array of UUIDs" });
      return;
    }
    for (const id of project_ids) {
      if (!UUID_REGEX.test(id)) {
        res.status(400).json({ error: `Invalid UUID: ${id}` });
        return;
      }
    }
    const widget = await resolveWidget(req.params.idOrSlug);
    if (!widget) {
      res.status(404).json({ error: "widget not found" });
      return;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM project_widgets WHERE widget_id = $1", [widget.id]);
      for (const projectId of project_ids) {
        await client.query(
          "INSERT INTO project_widgets (project_id, widget_id) VALUES ($1, $2) ON CONFLICT DO NOTHING",
          [projectId, widget.id]
        );
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
    const result = await query(
      `SELECT p.id, p.name, p.slug
       FROM projects p
       INNER JOIN project_widgets pw ON pw.project_id = p.id
       WHERE pw.widget_id = $1
       ORDER BY p.name`,
      [widget.id]
    );
    res.json({ projects: result.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/widgets/:idOrSlug/invoke - run the widget's invoke action directly.
// Test/preview harness: exercises invokeWidget without an LLM round-trip. The
// LLM path reaches the same code via the registry (handler 'widget:<slug>').
router.post("/v1/widgets/:idOrSlug/invoke", async (req, res) => {
  try {
    const widget = await resolveWidget(req.params.idOrSlug);
    if (!widget) {
      res.status(404).json({ error: "widget not found" });
      return;
    }
    const input = asRecord((req.body as { input?: unknown }).input);
    const context: ToolContext = { assistantId: "system", workspaceDir: "/workspace" };
    const result = await invokeWidget(widget.slug, input, context);
    res.status(result.success ? 200 : 400).json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
