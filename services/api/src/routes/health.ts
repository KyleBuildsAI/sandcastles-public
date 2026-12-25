import { Router } from "express";
import { testConnection as testDb } from "../lib/db.js";
import { testConnection as testRedis } from "../lib/redis.js";
import { testConnection as testLlm } from "../lib/llm.js";

const router = Router();

router.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// Conventional k8s-style alias; same public liveness answer.
router.get("/healthz", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

router.get("/health/db", async (_req, res) => {
  try {
    await testDb();
    res.json({ status: "ok", service: "postgres" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(503).json({ status: "error", service: "postgres", error: message });
  }
});

router.get("/health/redis", async (_req, res) => {
  try {
    await testRedis();
    res.json({ status: "ok", service: "redis" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(503).json({ status: "error", service: "redis", error: message });
  }
});

router.get("/health/llm", async (_req, res) => {
  try {
    await testLlm();
    res.json({ status: "ok", service: "litellm" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(503).json({ status: "error", service: "litellm", error: message });
  }
});

export default router;
