import { Router } from "express";
import { timingSafeEqual } from "crypto";
import { query } from "../lib/db.js";
import { setPin, resolveApproval, verifyPin } from "../lib/approval.js";
import { logEvent } from "../lib/observability/logger.js";
import { checkRateLimit, recordLoginAttempt } from "../lib/auth.js";
import { UUID_REGEX } from "../lib/validation.js";

const router = Router();

const LOOPBACK_IPS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
function setupTokenMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}


// GET /v1/approvals/pending
router.get("/v1/approvals/pending", async (_req, res) => {
  try {
    // LEFT JOIN, not JOIN: synthesizer candidate approvals (migration
    // 080's target_kind/target_id) have no subtask, and the old inner
    // join silently hid them - Sandy would narrate "2 approvals
    // pending" while this endpoint returned []. Their task_id is null;
    // target_kind tells the client which resolve path to use
    // (/v1/approvals/:id for subtask gates, /v1/synthesizer/* for
    // candidates).
    const result = await query<{
      id: string;
      subtask_id: string | null;
      task_id: string | null;
      tier: number;
      category: string;
      summary: string;
      pin_required: boolean;
      created_at: Date;
      target_kind: string | null;
      target_id: string | null;
    }>(
      `SELECT ap.id, ap.subtask_id, s.task_id, ap.tier, ap.category, ap.summary, ap.pin_required, ap.created_at,
              ap.target_kind, ap.target_id
       FROM approvals ap
       LEFT JOIN subtasks s ON ap.subtask_id = s.id
       WHERE ap.status = 'pending'
       ORDER BY ap.created_at ASC`
    );

    res.json({ approvals: result.rows });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

// POST /v1/approvals/:id
router.post("/v1/approvals/:id", async (req, res) => {
  const approvalId = req.params.id;

  if (!UUID_REGEX.test(approvalId)) {
    res.status(400).json({ error: "Invalid approval ID format" });
    return;
  }

  const { decision, pin } = req.body as { decision?: string; pin?: string };

  if (decision !== "approved" && decision !== "rejected") {
    res.status(400).json({ error: "decision must be 'approved' or 'rejected'" });
    return;
  }

  try {
    const { subtaskId } = await resolveApproval(approvalId, decision, pin);
    res.json({
      status: decision,
      subtask_id: subtaskId,
      message: decision === "approved"
        ? "Approval resolved. Subtask will resume."
        : "Approval rejected. Task has been cancelled.",
    });
  } catch (err) {
    const statusCode = (err as { statusCode?: number }).statusCode ?? 500;
    const msg = err instanceof Error ? err.message : String(err);
    res.status(statusCode).json({ error: msg });
  }
});

// GET /v1/config/pin/status - public, returns whether a PIN is configured
router.get("/v1/config/pin/status", async (_req, res) => {
  try {
    const result = await query<{ count: string }>("SELECT COUNT(*)::text as count FROM approval_config");
    const configured = parseInt(result.rows[0]?.count ?? "0", 10) > 0;
    res.json({ configured });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /v1/config/pin
router.post("/v1/config/pin", async (req, res) => {
  const ip = req.ip ?? req.socket.remoteAddress ?? "unknown";
  const body = req.body as { pin?: string; current_pin?: string; new_pin?: string; setup_token?: string };

  // Treat `pin` as a synonym for `new_pin` (initial setup convenience)
  const newPin = body.new_pin ?? body.pin;
  const currentPin = body.current_pin;

  if (!newPin || typeof newPin !== "string") {
    res.status(400).json({ error: "new_pin is required" });
    return;
  }

  if (!/^\d{4,6}$/.test(newPin)) {
    res.status(400).json({ error: "PIN must be 4-6 digits" });
    return;
  }

  try {
    // Check if a PIN already exists
    const existing = await query<{ count: string }>("SELECT COUNT(*)::text as count FROM approval_config");
    const pinExists = parseInt(existing.rows[0]?.count ?? "0", 10) > 0;

    if (!pinExists) {
      // Initial setup is necessarily unauthenticated, so it must be tightly
      // gated or a remote attacker could claim an un-provisioned instance and
      // own it. Allow it ONLY from the local host, or when SETUP_TOKEN is set
      // and matches a header/body token (for deliberate remote provisioning).
      const setupToken = process.env.SETUP_TOKEN ?? "";
      const provided = (typeof body.setup_token === "string" ? body.setup_token : "") || req.header("X-Setup-Token") || "";
      const isLoopback = LOOPBACK_IPS.has(req.ip ?? "");
      const tokenOk = setupToken.length > 0 && setupTokenMatches(provided, setupToken);
      if (!isLoopback && !tokenOk) {
        logEvent("warn", "auth", "Refused remote initial PIN setup", { metadata: { ip } });
        res.status(403).json({
          error: setupToken
            ? "initial setup requires a valid X-Setup-Token"
            : "initial setup is only allowed from the local host; set SETUP_TOKEN to provision remotely",
        });
        return;
      }
      await setPin(newPin);
      logEvent("info", "auth", "PIN initialized", { metadata: { ip } });
      res.json({ message: "PIN configured successfully" });
      return;
    }

    // Change mode - current_pin required
    // Apply rate limiting (shared with login)
    const rateCheck = checkRateLimit(ip);
    if (!rateCheck.allowed) {
      logEvent("warn", "auth", "PIN change rate limit triggered", { metadata: { ip } });
      res.status(429).json({ error: "Too many attempts", retry_after: rateCheck.retryAfter });
      return;
    }

    if (!currentPin || typeof currentPin !== "string") {
      res.status(400).json({ error: "current_pin is required to change an existing PIN" });
      return;
    }

    if (!/^\d{4,6}$/.test(currentPin)) {
      res.status(400).json({ error: "PIN must be 4-6 digits" });
      return;
    }

    const valid = await verifyPin(currentPin);
    if (!valid) {
      recordLoginAttempt(ip, false);
      logEvent("warn", "auth", "PIN change failed: wrong current PIN", { metadata: { ip } });
      res.status(401).json({ error: "Current PIN is incorrect" });
      return;
    }

    recordLoginAttempt(ip, true);
    await setPin(newPin);
    logEvent("info", "auth", "PIN changed", { metadata: { ip } });
    res.json({ message: "PIN updated successfully" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: msg });
  }
});

export default router;
