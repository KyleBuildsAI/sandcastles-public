/**
 * User feedback (bug / feature request) with optional screenshot. Delivered to
 * the maintainer by email (always, when Gmail is configured) and, if a GitHub
 * token + repo are set, also opened as a GitHub issue. The client also offers a
 * Discord join link. Keep this dead simple so reporting is one click.
 */
import { Router } from "express";
import nodemailer from "nodemailer";
import { logEvent } from "../lib/observability/logger.js";

const router = Router();
const FEEDBACK_EMAIL = process.env.FEEDBACK_EMAIL || process.env.NOTIFICATION_EMAIL || "";
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

router.post("/v1/feedback/report", async (req, res) => {
  const body = (req.body ?? {}) as { type?: unknown; text?: unknown; image?: unknown; context?: unknown };
  const kind = body.type === "feature" ? "Feature request" : "Bug report";
  const text = String(body.text ?? "").trim();
  if (!text) { res.status(400).json({ error: "Please describe the bug or request." }); return; }
  if (text.length > 12000) { res.status(400).json({ error: "That's a lot of detail - please trim it under 12000 characters." }); return; }

  // Optional screenshot as a data URI.
  const attachments: Array<{ filename: string; content: Buffer; contentType: string }> = [];
  if (typeof body.image === "string" && body.image.startsWith("data:image/")) {
    const m = body.image.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
    if (m) {
      const buf = Buffer.from(m[2], "base64");
      if (buf.length > 0 && buf.length <= MAX_IMAGE_BYTES) {
        const ext = m[1].split("/")[1].replace("jpeg", "jpg").replace("svg+xml", "svg");
        attachments.push({ filename: `feedback-screenshot.${ext}`, content: buf, contentType: m[1] });
      }
    }
  }

  const ctx = (body.context && typeof body.context === "object" ? body.context : {}) as Record<string, unknown>;
  const contextLines = [
    ctx.page ? `Page: ${String(ctx.page).slice(0, 300)}` : null,
    ctx.userAgent ? `User agent: ${String(ctx.userAgent).slice(0, 240)}` : null,
    `Submitted: ${new Date().toISOString()}`,
  ].filter(Boolean).join("\n");

  const subject = `[SandCastles ${kind}] ${text.slice(0, 70).replace(/\s+/g, " ")}`;
  const message = `${kind}${attachments.length ? " (screenshot attached)" : ""}\n\n${text}\n\n---\n${contextLines}`;

  const channels: string[] = [];
  const errors: string[] = [];

  // 1. Email (primary).
  const gmailUser = process.env.GMAIL_ADDRESS;
  const gmailPass = process.env.GMAIL_APP_PASSWORD;
  if (gmailUser && gmailPass) {
    try {
      const port = parseInt(process.env.GMAIL_SMTP_PORT || "465", 10);
      const transport = nodemailer.createTransport({
        host: process.env.GMAIL_SMTP_HOST || "smtp.gmail.com",
        port, secure: port === 465,
        auth: { user: gmailUser, pass: gmailPass },
      });
      await transport.sendMail({ from: gmailUser, to: FEEDBACK_EMAIL, replyTo: gmailUser, subject, text: message, attachments });
      channels.push("email");
    } catch (e) {
      errors.push(`email: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 2. GitHub issue (if configured: GITHUB_TOKEN + GITHUB_REPO="owner/repo").
  const ghToken = process.env.GITHUB_TOKEN;
  const ghRepo = process.env.GITHUB_REPO;
  if (ghToken && ghRepo) {
    try {
      const r = await fetch(`https://api.github.com/repos/${ghRepo}/issues`, {
        method: "POST",
        headers: { Authorization: `Bearer ${ghToken}`, Accept: "application/vnd.github+json", "Content-Type": "application/json", "User-Agent": "SandCastles-Feedback" },
        body: JSON.stringify({ title: subject.replace(/^\[SandCastles [^\]]+\]\s*/, ""), body: message, labels: [kind === "Feature request" ? "enhancement" : "bug"] }),
      });
      if (r.ok) channels.push("github");
      else errors.push(`github: HTTP ${r.status}`);
    } catch (e) {
      errors.push(`github: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  if (channels.length === 0) {
    logEvent("warn", "feedback", `feedback delivery failed: ${errors.join("; ")}`);
    res.status(503).json({ error: "Couldn't deliver your feedback right now. Please join our Discord instead.", errors });
    return;
  }
  logEvent("info", "feedback", `feedback (${kind}) delivered via ${channels.join(", ")}`);
  res.json({ ok: true, channels });
});

export default router;
