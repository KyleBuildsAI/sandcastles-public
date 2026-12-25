import { Router } from "express";
import { voiceBearerAuth } from "./voice-turns.js";

const router = Router();
router.use(voiceBearerAuth());
router.get("/:id", async (req, res) => {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(req.params.id)) {
    res.status(400).json({ error: "Invalid job identifier" }); return;
  }
  try {
    const { voiceJobView } = await import("../lib/voice/job-store.js");
    const { voiceActionView } = await import("../lib/voice/actions.js");
    const job = await voiceJobView(req.params.id) ?? await voiceActionView(req.params.id);
    if (!job) { res.status(404).json({ error: "Job not found" }); return; }
    res.json(job);
  } catch { res.status(503).json({ error: "Job status is unavailable" }); }
});
export default router;
