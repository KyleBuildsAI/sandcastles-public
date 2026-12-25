import { Router } from "express";
import { getChannelsWithStatus, setChannelEnabled, channelDiagnostics, CHANNEL_CATALOG } from "../lib/channels.js";

const router = Router();

// GET /v1/channels - the full catalog with live status (env presence + enabled).
router.get("/v1/channels", async (_req, res) => {
  try {
    res.json({ channels: await getChannelsWithStatus() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/channels/:id/diagnostics - recent logs + tailored troubleshooting.
router.get("/v1/channels/:id/diagnostics", async (req, res) => {
  try {
    const diag = await channelDiagnostics(req.params.id);
    if (!diag) { res.status(404).json({ error: "unknown channel" }); return; }
    res.json(diag);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PUT /v1/channels/:id - toggle a channel. Implemented bridges honor this at
// boot (a disabled channel's bridge won't start on the next restart).
router.put("/v1/channels/:id", async (req, res) => {
  const { enabled } = (req.body ?? {}) as { enabled?: boolean };
  if (typeof enabled !== "boolean") { res.status(400).json({ error: "enabled (boolean) is required" }); return; }
  if (!CHANNEL_CATALOG.some((c) => c.id === req.params.id)) { res.status(404).json({ error: "unknown channel" }); return; }
  try {
    await setChannelEnabled(req.params.id, enabled);
    res.json({ channels: await getChannelsWithStatus() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
