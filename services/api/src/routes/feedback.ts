import { Router } from "express";
import { query } from "../lib/db.js";
import { logEvent } from "../lib/observability/logger.js";

const router = Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// POST /v1/messages/:id/feedback - submit thumbs up/down with optional note
router.post("/v1/messages/:id/feedback", async (req, res) => {
  const messageId = req.params.id;
  if (!UUID_RE.test(messageId)) {
    res.status(400).json({ error: "Invalid message ID" });
    return;
  }

  const { rating, note, task_id, model_used, assistant_slug } = req.body as {
    rating?: string;
    note?: string;
    task_id?: string;
    model_used?: string;
    assistant_slug?: string;
  };

  if (rating !== "up" && rating !== "down") {
    res.status(400).json({ error: "rating must be 'up' or 'down'" });
    return;
  }

  try {
    const result = await query<{ id: string }>(
      `INSERT INTO message_feedback (message_id, task_id, rating, note, model_used, assistant_slug)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [messageId, task_id ?? null, rating, note ?? null, model_used ?? null, assistant_slug ?? null],
    );

    logEvent("info", "feedback", `Message ${rating}: ${note?.slice(0, 100) ?? "(no note)"}`, {
      metadata: { message_id: messageId, rating, model_used, assistant_slug },
    });

    res.status(201).json({ id: result.rows[0].id, rating, note });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /v1/feedback - list recent feedback for the meta-harness
router.get("/v1/feedback", async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit as string ?? "50", 10), 200);
  try {
    const result = await query(
      `SELECT id, message_id, task_id, rating, note, model_used, assistant_slug, created_at
       FROM message_feedback ORDER BY created_at DESC LIMIT $1`,
      [limit],
    );
    res.json({ feedback: result.rows });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
