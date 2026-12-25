import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";

const GMAIL_ADDRESS = process.env.GMAIL_ADDRESS ?? "";
const GMAIL_APP_PASSWORD = process.env.GMAIL_APP_PASSWORD ?? "";
const IMAP_HOST = process.env.GMAIL_IMAP_HOST ?? "imap.gmail.com";
const IMAP_PORT = parseInt(process.env.GMAIL_IMAP_PORT ?? "993", 10);
const SMTP_HOST = process.env.GMAIL_SMTP_HOST ?? "smtp.gmail.com";
const SMTP_PORT = parseInt(process.env.GMAIL_SMTP_PORT ?? "465", 10);

function checkConfigured(): void {
  if (!GMAIL_ADDRESS || !GMAIL_APP_PASSWORD) {
    throw new Error("Gmail not configured. Set GMAIL_ADDRESS and GMAIL_APP_PASSWORD in .env.");
  }
}

function createImapClient(): ImapFlow {
  return new ImapFlow({
    host: IMAP_HOST,
    port: IMAP_PORT,
    secure: true,
    auth: { user: GMAIL_ADDRESS, pass: GMAIL_APP_PASSWORD },
    logger: false,
  });
}

function createSmtpTransport() {
  return nodemailer.createTransport({
    host: SMTP_HOST,
    port: SMTP_PORT,
    secure: true,
    auth: { user: GMAIL_ADDRESS, pass: GMAIL_APP_PASSWORD },
  });
}

async function listUnread(input: Record<string, unknown>): Promise<string> {
  checkConfigured();
  const limit = (input.limit as number) ?? 10;
  const client = createImapClient();
  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const uids = await client.search({ seen: false });
      if (uids.length === 0) return "No unread emails.";

      const selected = uids.slice(-limit).reverse();
      const lines: string[] = [];
      for await (const msg of client.fetch(selected, { envelope: true, uid: true })) {
        const env = msg.envelope;
        const from = env.from?.[0]?.address ?? "unknown";
        const subject = env.subject ?? "(no subject)";
        const date = env.date?.toISOString().split("T")[0] ?? "";
        lines.push(`[UID ${msg.uid}] ${date} From: ${from} - ${subject}`);
      }
      return lines.join("\n") || "No unread emails.";
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

async function readEmail(input: Record<string, unknown>): Promise<string> {
  checkConfigured();
  const uid = input.uid as number;
  if (!uid) return "Error: uid is required.";

  const client = createImapClient();
  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const msg = await client.fetchOne(uid, { envelope: true, source: true }, { uid: true });
      const env = msg.envelope;
      const from = env.from?.map((a: { name?: string; address?: string }) => `${a.name ?? ""} <${a.address ?? ""}>`).join(", ") ?? "unknown";
      const to = env.to?.map((a: { address?: string }) => a.address).join(", ") ?? "unknown";
      const subject = env.subject ?? "(no subject)";
      const date = env.date?.toISOString() ?? "";

      let body = "";
      if (msg.source) {
        const raw = msg.source.toString("utf-8");
        // Simple extraction: find text after double newline (headers end)
        const headerEnd = raw.indexOf("\r\n\r\n");
        if (headerEnd > 0) {
          body = raw.substring(headerEnd + 4);
          // Strip HTML tags if present
          if (body.includes("<html") || body.includes("<HTML")) {
            body = body.replace(/<[^>]*>/g, "").replace(/&nbsp;/gi, " ").replace(/\s{2,}/g, " ").trim();
          }
        }
      }

      if (body.length > 10240) body = body.substring(0, 10240) + "\n...[truncated]";

      return `From: ${from}\nTo: ${to}\nSubject: ${subject}\nDate: ${date}\n\n${body}`;
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

async function searchEmails(input: Record<string, unknown>): Promise<string> {
  checkConfigured();
  const searchQuery = input.query as string;
  if (!searchQuery) return "Error: query is required.";
  const limit = (input.limit as number) ?? 10;

  const client = createImapClient();
  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const uids = await client.search({ text: searchQuery });
      if (uids.length === 0) return `No emails matching "${searchQuery}".`;

      const selected = uids.slice(-limit).reverse();
      const lines: string[] = [];
      for await (const msg of client.fetch(selected, { envelope: true, uid: true })) {
        const env = msg.envelope;
        const from = env.from?.[0]?.address ?? "unknown";
        const subject = env.subject ?? "(no subject)";
        const date = env.date?.toISOString().split("T")[0] ?? "";
        lines.push(`[UID ${msg.uid}] ${date} From: ${from} - ${subject}`);
      }
      return lines.join("\n") || "No results.";
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

async function sendEmail(input: Record<string, unknown>): Promise<string> {
  checkConfigured();
  const { to, subject, body, cc } = input as { to?: string; subject?: string; body?: string; cc?: string };
  if (!to || !subject || !body) return "Error: to, subject, and body are required.";

  const transport = createSmtpTransport();
  const info = await transport.sendMail({
    from: GMAIL_ADDRESS,
    to,
    cc: cc || undefined,
    subject,
    text: body,
  });

  return `Email sent to ${to}. Message-ID: ${info.messageId}`;
}

/**
 * Workflow-facing wrapper around sendEmail with throw semantics.
 *
 * The underlying sendEmail returns error strings (`"Error: ..."`) on
 * validation failures rather than throwing, which fits its tool-call
 * dispatch style but breaks try/catch in the workflow notify handler.
 * This wrapper inspects the return and throws on the `"Error:"` prefix
 * so callers can use a single try/catch path for both validation and
 * underlying SMTP failures.
 *
 * Used by the notify:email subtype in services/api/src/lib/workflows/executor.ts.
 */
export async function sendEmailFromWorkflow(to: string, subject: string, body: string): Promise<string> {
  const result = await sendEmail({ to, subject, body });
  if (typeof result === "string" && result.startsWith("Error:")) {
    throw new Error(result);
  }
  return result;
}

async function replyEmail(input: Record<string, unknown>): Promise<string> {
  checkConfigured();
  const uid = input.uid as number;
  const replyBody = input.body as string;
  if (!uid || !replyBody) return "Error: uid and body are required.";

  // Fetch original email for reply headers
  const client = createImapClient();
  let originalFrom = "";
  let originalSubject = "";
  let originalMessageId = "";

  try {
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const msg = await client.fetchOne(uid, { envelope: true }, { uid: true });
      originalFrom = msg.envelope.from?.[0]?.address ?? "";
      originalSubject = msg.envelope.subject ?? "";
      originalMessageId = msg.envelope.messageId ?? "";
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }

  if (!originalFrom) return "Error: Could not find original email.";

  const subject = originalSubject.startsWith("Re:") ? originalSubject : `Re: ${originalSubject}`;
  const transport = createSmtpTransport();
  const info = await transport.sendMail({
    from: GMAIL_ADDRESS,
    to: originalFrom,
    subject,
    text: replyBody,
    inReplyTo: originalMessageId || undefined,
    references: originalMessageId || undefined,
  });

  return `Reply sent to ${originalFrom}. Message-ID: ${info.messageId}`;
}

export async function executeEmailTool(toolName: string, input: Record<string, unknown>): Promise<string> {
  try {
    switch (toolName) {
      case "email_list_unread": return await listUnread(input);
      case "email_read": return await readEmail(input);
      case "email_search": return await searchEmails(input);
      case "email_send": return await sendEmail(input);
      case "email_reply": return await replyEmail(input);
      default: return `Unknown email tool: ${toolName}`;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return `Email error: ${msg}`;
  }
}
