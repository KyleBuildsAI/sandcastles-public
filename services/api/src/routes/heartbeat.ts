import { Router } from "express";
import { query } from "../lib/db.js";
import { getHeartbeatConfig, updateHeartbeatConfig, getNextBeatTime, runHeartbeat } from "../lib/heartbeat/index.js";
import { logEvent } from "../lib/observability/logger.js";

const router = Router();

// GET /v1/heartbeat - config + next beat + recent beats (the page's one poll).
router.get("/v1/heartbeat", async (_req, res) => {
  try {
    const [config, next, beats] = await Promise.all([
      getHeartbeatConfig(),
      getNextBeatTime(),
      query("SELECT id, status, trigger, result, quiet_hours, duration_ms, created_at FROM heartbeat_beats ORDER BY created_at DESC LIMIT 30"),
    ]);
    res.json({ config, next_beat_at: next, beats: beats.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PUT /v1/heartbeat/config - update settings; resyncs the schedule.
router.put("/v1/heartbeat/config", async (req, res) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const config = await updateHeartbeatConfig({
      enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
      interval_minutes: typeof body.interval_minutes === "number" ? body.interval_minutes : undefined,
      checklist: typeof body.checklist === "string" ? body.checklist : undefined,
      quiet_enabled: typeof body.quiet_enabled === "boolean" ? body.quiet_enabled : undefined,
      quiet_start: typeof body.quiet_start === "number" ? body.quiet_start : undefined,
      quiet_end: typeof body.quiet_end === "number" ? body.quiet_end : undefined,
      notify_push: typeof body.notify_push === "boolean" ? body.notify_push : undefined,
    });
    res.json({ config, next_beat_at: await getNextBeatTime() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/heartbeat/beat-now - manual pulse (fire-and-forget; page polls).
router.post("/v1/heartbeat/beat-now", async (_req, res) => {
  try {
    const running = await query("SELECT 1 FROM heartbeat_beats WHERE status = 'running' AND created_at > now() - interval '5 minutes' LIMIT 1");
    if (running.rows.length > 0) {
      res.status(409).json({ error: "A beat is already in progress." });
      return;
    }
    void runHeartbeat("manual").catch((e) => logEvent("error", "heartbeat", `manual beat crashed: ${e}`));
    res.json({ started: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
