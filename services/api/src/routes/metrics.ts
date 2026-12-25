import { Router } from "express";
import { getMetrics } from "../lib/observability/metrics.js";

const router = Router();

router.get("/v1/metrics", async (req, res) => {
  try {
    const period = (req.query.period as string) ?? "day";
    if (!["day", "week", "month"].includes(period)) {
      res.status(400).json({ error: "period must be day, week, or month" });
      return;
    }
    const metrics = await getMetrics(period as "day" | "week" | "month");
    res.json(metrics);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
