import { Router } from "express";
import { getWorkstationManager } from "../lib/workstation-manager.js";

const router = Router();

router.get("/v1/workstation/status", async (_req, res) => {
  try {
    const wm = getWorkstationManager();
    const available = wm.isAvailable();
    const reason = available ? null : "workstation unreachable on Tailscale";
    const lastChecked = wm.getLastPingAt() ?? new Date().toISOString();
    const loadedModels = available ? await wm.getLoadedModels() : [];
    res.json({ available, reason, lastChecked, loadedModels });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ available: false, reason: msg, lastChecked: new Date().toISOString(), loadedModels: [] });
  }
});

export default router;
