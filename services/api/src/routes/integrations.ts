import { Router } from "express";
import { existsSync } from "node:fs";
import { query } from "../lib/db.js";
import { UUID_REGEX } from "../lib/validation.js";

const router = Router();

function getCalendarStatus(): { status: string; details: Record<string, string> } {
  const path = process.env.GOOGLE_SERVICE_ACCOUNT_PATH ?? "";
  if (!path || !existsSync(path)) {
    return { status: "not_configured", details: { reason: "Service account key not found" } };
  }
  return {
    status: "connected",
    details: { calendar_id: process.env.GOOGLE_CALENDAR_ID ?? "primary", key_path: path },
  };
}

function getGmailStatus(): { status: string; details: Record<string, string> } {
  const addr = process.env.GMAIL_ADDRESS ?? "";
  const pass = process.env.GMAIL_APP_PASSWORD ?? "";
  if (!addr || !pass) {
    return { status: "not_configured", details: { reason: "GMAIL_ADDRESS or GMAIL_APP_PASSWORD not set" } };
  }
  return { status: "connected", details: { address: addr } };
}

// ── Custom (user-added) integrations ─────────────────────────────────────────

interface CustomRow {
  id: string; kind: "webhook" | "api_key"; service: string; label: string;
  config: Record<string, unknown>; enabled: boolean; created_at: Date;
}

/** Never leak the raw secret (webhook URL / key). Show a recognizable hint. */
function maskCustom(r: CustomRow): Record<string, string> {
  if (r.kind === "webhook") {
    const url = String(r.config.url ?? "");
    let host = "configured";
    try { host = new URL(url).host; } catch { /* keep default */ }
    return { type: "Incoming webhook", endpoint: `${host} · ••••` };
  }
  return { type: "API key", key: "••••••••" };
}

router.get("/v1/integrations", async (_req, res) => {
  try {
    const calTools = await query<{ name: string; enabled: boolean }>(
      "SELECT name, enabled FROM tools WHERE handler = 'calendar' ORDER BY name"
    );
    const emailTools = await query<{ name: string; enabled: boolean }>(
      "SELECT name, enabled FROM tools WHERE handler = 'email' ORDER BY name"
    );

    const cal = getCalendarStatus();
    const gmail = getGmailStatus();

    const custom = await query<CustomRow>(
      "SELECT id, kind, service, label, config, enabled, created_at FROM custom_integrations ORDER BY created_at DESC"
    );

    res.json({
      integrations: [
        { service: "google_calendar", display_name: "Google Calendar", status: cal.status, details: cal.details, tools: calTools.rows, builtin: true },
        { service: "gmail", display_name: "Gmail", status: gmail.status, details: gmail.details, tools: emailTools.rows, builtin: true },
        ...custom.rows.map((r) => ({
          id: r.id,
          service: r.service,
          display_name: r.label,
          status: r.enabled ? "connected" : "disabled",
          details: maskCustom(r),
          tools: [] as Array<{ name: string; enabled: boolean }>,
          kind: r.kind,
          builtin: false,
        })),
      ],
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Create a user-added integration (webhook or api_key).
router.post("/v1/integrations", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const kind = body.kind === "api_key" ? "api_key" : body.kind === "webhook" ? "webhook" : "";
  const service = typeof body.service === "string" ? body.service.trim().toLowerCase().slice(0, 40) : "";
  const label = typeof body.label === "string" ? body.label.trim().slice(0, 80) : "";
  if (!kind) { res.status(400).json({ error: "kind must be 'webhook' or 'api_key'" }); return; }
  if (!service || !label) { res.status(400).json({ error: "service and label are required" }); return; }

  let config: Record<string, unknown>;
  if (kind === "webhook") {
    const url = typeof body.url === "string" ? body.url.trim() : "";
    let ok = false;
    try { const u = new URL(url); ok = u.protocol === "https:" || u.protocol === "http:"; } catch { ok = false; }
    if (!ok) { res.status(400).json({ error: "a valid webhook URL (http/https) is required" }); return; }
    config = { url };
  } else {
    const value = typeof body.value === "string" ? body.value.trim() : "";
    if (!value) { res.status(400).json({ error: "a key/token value is required" }); return; }
    config = { value, ...(typeof body.base_url === "string" && body.base_url.trim() ? { base_url: body.base_url.trim() } : {}) };
  }

  try {
    const r = await query<CustomRow>(
      "INSERT INTO custom_integrations (kind, service, label, config) VALUES ($1, $2, $3, $4) RETURNING id, kind, service, label, config, enabled, created_at",
      [kind, service, label, JSON.stringify(config)]
    );
    const row = r.rows[0];
    res.status(201).json({ integration: { id: row.id, service: row.service, display_name: row.label, kind: row.kind } });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Remove a user-added integration. (Built-in Calendar/Gmail are not stored here
// and so aren't deletable — they're configured via the server's env/config.)
router.delete("/v1/integrations/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "invalid id" }); return; }
  try {
    const r = await query<{ id: string }>("DELETE FROM custom_integrations WHERE id = $1 RETURNING id", [req.params.id]);
    if (r.rows.length === 0) { res.status(404).json({ error: "integration not found" }); return; }
    res.json({ deleted: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// Fire a test payload at a webhook integration so the user gets immediate
// proof the connection works.
router.post("/v1/integrations/:id/test", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "invalid id" }); return; }
  try {
    const r = await query<CustomRow>("SELECT id, kind, config FROM custom_integrations WHERE id = $1", [req.params.id]);
    if (r.rows.length === 0) { res.status(404).json({ error: "integration not found" }); return; }
    const row = r.rows[0];
    if (row.kind !== "webhook") { res.status(400).json({ error: "only webhook integrations can be tested" }); return; }
    const url = String(row.config.url ?? "");
    const msg = "✅ SandCastles test — this webhook integration is connected.";
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10_000);
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: msg, content: msg, source: "sandcastles", kind: "test" }),
        signal: ctrl.signal,
      });
      if (!resp.ok) {
        const t = await resp.text().catch(() => "");
        res.status(502).json({ ok: false, error: `webhook returned HTTP ${resp.status}${t ? `: ${t.slice(0, 140)}` : ""}` });
        return;
      }
      res.json({ ok: true, status: resp.status });
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    res.status(502).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/v1/credentials", async (_req, res) => {
  try {
    const result = await query<{ service: string; credential_type: string; created_at: Date }>(
      "SELECT service, credential_type, created_at FROM credentials ORDER BY service"
    );
    const calConfigured = existsSync(process.env.GOOGLE_SERVICE_ACCOUNT_PATH ?? "");
    const gmailConfigured = !!(process.env.GMAIL_ADDRESS && process.env.GMAIL_APP_PASSWORD);

    res.json({
      credentials: [
        ...result.rows.map((r) => ({ service: r.service, type: r.credential_type, configured: true, created_at: r.created_at })),
        { service: "google_calendar", type: "service_account", configured: calConfigured },
        { service: "gmail", type: "app_password", configured: gmailConfigured },
      ],
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
