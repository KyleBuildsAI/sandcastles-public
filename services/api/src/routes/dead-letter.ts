import { Router } from "express";
import { randomUUID } from "node:crypto";
import { UUID_REGEX } from "../lib/validation.js";
import { taskQueue } from "../lib/queue.js";
import {
  listDeadLetter,
  getDeadLetter,
  retryDeadLetter,
  resolveDeadLetter,
} from "../lib/dead-letter.js";

const router = Router();

// GET /v1/dead-letter - list dead-lettered jobs (error, timestamps, status).
router.get("/v1/dead-letter", async (req, res) => {
  try {
    const status = req.query.status as "dead" | "retried" | "resolved" | undefined;
    const queueName = req.query.queue as string | undefined;
    const limit = parseInt((req.query.limit as string) || "50", 10);
    const offset = parseInt((req.query.offset as string) || "0", 10);
    const result = await listDeadLetter({ status, queueName, limit, offset });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/dead-letter/:id - full detail incl. stack + payload.
router.get("/v1/dead-letter/:id", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  try {
    const row = await getDeadLetter(req.params.id);
    if (!row) { res.status(404).json({ error: "Not found" }); return; }
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/dead-letter/:id/retry - re-enqueue the original job with fresh attempts.
router.post("/v1/dead-letter/:id/retry", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  try {
    const result = await retryDeadLetter(req.params.id);
    if (!result.ok) { res.status(409).json({ error: result.error }); return; }
    res.json({ retried: true, job_id: result.jobId });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/dead-letter/:id/resolve - dismiss without retrying.
router.post("/v1/dead-letter/:id/resolve", async (req, res) => {
  if (!UUID_REGEX.test(req.params.id)) { res.status(400).json({ error: "Invalid id" }); return; }
  try {
    const ok = await resolveDeadLetter(req.params.id);
    if (!ok) { res.status(409).json({ error: "not in a resolvable state" }); return; }
    res.json({ resolved: true });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/dead-letter/_selftest - enqueue a job that fails permanently, so it
// lands in the DLQ (and can then be retried successfully). Proof/diagnostic.
router.post("/v1/dead-letter/_selftest", async (_req, res) => {
  try {
    const token = randomUUID();
    // attempts:1 so it fails permanently on the first (only) attempt.
    const job = await taskQueue.add("dlq-selftest", { token }, { attempts: 1 });
    res.status(202).json({ enqueued: true, job_id: job.id, token });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
