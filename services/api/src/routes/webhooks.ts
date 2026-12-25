import { Router } from "express";
import { timingSafeEqual } from "crypto";
import { query } from "../lib/db.js";
import { executeWorkflow } from "../lib/workflows/executor.js";
import { logEvent } from "../lib/observability/logger.js";

const router = Router();

interface WebhookRow {
  id: string;
  workflow_id: string;
  trigger_node_id: string;
  path: string;
  secret: string | null;
  enabled: boolean;
}

function safeEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

router.post("/v1/webhooks/:path", async (req, res) => {
  const path = req.params.path;
  const rows = await query<WebhookRow>(
    `SELECT id, workflow_id, trigger_node_id, path, secret, enabled
     FROM workflow_webhooks WHERE path = $1`,
    [path],
  );
  if (rows.rows.length === 0) {
    res.status(404).json({ error: "webhook not found" });
    return;
  }
  const hook = rows.rows[0];
  if (!hook.enabled) {
    res.status(403).json({ error: "webhook disabled" });
    return;
  }

  // Webhooks are public (mounted before authMiddleware) and trigger workflow
  // execution, so the per-hook secret is MANDATORY - a null/empty secret means
  // the row is not safe to trigger and we fail closed rather than running the
  // workflow unauthenticated.
  if (!hook.secret) {
    logEvent("warn", "workflow-webhook", `Refused secretless webhook /v1/webhooks/${path}`);
    res.status(403).json({ error: "webhook has no secret configured; refusing to trigger" });
    return;
  }
  const provided = req.header("X-SC-Webhook-Secret") ?? "";
  if (!provided || !safeEqual(provided, hook.secret)) {
    logEvent("warn", "workflow-webhook", `Bad secret for /v1/webhooks/${path}`);
    res.status(401).json({ error: "invalid or missing X-SC-Webhook-Secret header" });
    return;
  }

  const payload = {
    body: req.body ?? {},
    query: req.query ?? {},
    headers: {
      "user-agent": req.header("User-Agent") ?? null,
      "content-type": req.header("Content-Type") ?? null,
    },
    received_at: new Date().toISOString(),
    webhook_path: path,
    trigger_node_id: hook.trigger_node_id,
  };

  try {
    const result = await executeWorkflow(hook.workflow_id, payload, "webhook");
    await query(
      `UPDATE workflow_webhooks SET hit_count = hit_count + 1, last_hit_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [hook.id],
    );
    res.status(202).json({
      ok: true,
      workflow_run_id: result.runId,
      status: result.status,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("error", "workflow-webhook", `Webhook /v1/webhooks/${path} failed: ${msg}`, {
      metadata: { workflow_id: hook.workflow_id, webhook_id: hook.id },
    });
    res.status(500).json({ error: msg });
  }
});

export default router;
