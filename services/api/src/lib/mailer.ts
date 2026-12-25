/**
 * Shared outbound email via the configured Gmail SMTP account. Reused by the
 * feedback reporter and Wallet Guard low-balance alerts. Configured with
 * GMAIL_ADDRESS + GMAIL_APP_PASSWORD (host/port default to Gmail's SSL SMTP).
 */
import nodemailer from "nodemailer";

/** True when the SMTP credentials are present, so callers can no-op gracefully. */
export function mailerConfigured(): boolean {
  return !!(process.env.GMAIL_ADDRESS && process.env.GMAIL_APP_PASSWORD);
}

export async function sendEmail(opts: { to: string; subject: string; text: string }): Promise<void> {
  const user = process.env.GMAIL_ADDRESS;
  const pass = process.env.GMAIL_APP_PASSWORD;
  if (!user || !pass) {
    throw new Error("Email not configured (set GMAIL_ADDRESS and GMAIL_APP_PASSWORD)");
  }
  const port = parseInt(process.env.GMAIL_SMTP_PORT || "465", 10);
  const transport = nodemailer.createTransport({
    host: process.env.GMAIL_SMTP_HOST || "smtp.gmail.com",
    port,
    secure: port === 465,
    auth: { user, pass },
  });
  await transport.sendMail({ from: user, to: opts.to, replyTo: user, subject: opts.subject, text: opts.text });
}
