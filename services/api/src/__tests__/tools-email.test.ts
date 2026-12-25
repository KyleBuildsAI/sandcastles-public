/**
 * Email tool library tests (services/api/src/lib/tools/email.ts).
 *
 * This is a LIBRARY module, not a route: there is no Express router. The
 * harness mocks the two I/O dependencies the module imports at load time -
 * `imapflow` (ImapFlow class, used for IMAP read/search/reply) and
 * `nodemailer` (default export's createTransport, used for SMTP send/reply) -
 * then dynamically imports the module with a unique cache-busting query
 * suffix (same technique as wallets-routes.test.ts's startApp) so each test
 * gets a fresh module instance with freshly-read process.env config.
 *
 * IMPORTANT: email.ts reads GMAIL_ADDRESS / GMAIL_APP_PASSWORD from
 * process.env at MODULE LOAD time (top-level const). So we set those env
 * vars BEFORE importing to drive the checkConfigured() branch, and the
 * cache-busting import is what lets each test re-read them.
 *
 * Only `executeEmailTool` and `sendEmailFromWorkflow` are exported; the
 * per-tool handlers (listUnread/readEmail/searchEmails/sendEmail/replyEmail)
 * are exercised through executeEmailTool's switch.
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

// ── Shared mutable fixtures driven per test ──────────────────────────────────

interface Envelope {
  from?: Array<{ name?: string; address?: string }>;
  to?: Array<{ address?: string }>;
  subject?: string;
  date?: Date;
  messageId?: string;
}

interface FetchMsg {
  uid: number;
  envelope: Envelope;
  source?: Buffer;
}

interface ImapState {
  connectThrows: boolean;
  searchResult: number[];
  fetchMsgs: FetchMsg[];
  fetchOneResult: FetchMsg | null;
  // call recorders
  connectCalls: number;
  logoutCalls: number;
  lockReleaseCalls: number;
  searchArgs: unknown[];
  fetchOneArgs: unknown[];
}

interface SmtpState {
  sendThrows: boolean;
  messageId: string;
  lastSendMail: Record<string, unknown> | null;
  sendMailCalls: number;
}

const imap: ImapState = {
  connectThrows: false,
  searchResult: [],
  fetchMsgs: [],
  fetchOneResult: null,
  connectCalls: 0,
  logoutCalls: 0,
  lockReleaseCalls: 0,
  searchArgs: [],
  fetchOneArgs: [],
};

const smtp: SmtpState = {
  sendThrows: false,
  messageId: "<msg-123@gmail.com>",
  lastSendMail: null,
  sendMailCalls: 0,
};

function resetState(): void {
  imap.connectThrows = false;
  imap.searchResult = [];
  imap.fetchMsgs = [];
  imap.fetchOneResult = null;
  imap.connectCalls = 0;
  imap.logoutCalls = 0;
  imap.lockReleaseCalls = 0;
  imap.searchArgs = [];
  imap.fetchOneArgs = [];

  smtp.sendThrows = false;
  smtp.messageId = "<msg-123@gmail.com>";
  smtp.lastSendMail = null;
  smtp.sendMailCalls = 0;
}

// ── Mock imapflow: a class whose instances read the shared `imap` fixture ─────

class FakeImapFlow {
  // The module passes a config object; record nothing - we just need the API.
  constructor(_config: unknown) {
    // no-op
  }

  async connect(): Promise<void> {
    imap.connectCalls += 1;
    if (imap.connectThrows) throw new Error("imap connect failed");
  }

  async getMailboxLock(_mailbox: string): Promise<{ release: () => void }> {
    return {
      release: () => {
        imap.lockReleaseCalls += 1;
      },
    };
  }

  async search(criteria: unknown): Promise<number[]> {
    imap.searchArgs.push(criteria);
    return imap.searchResult;
  }

  // async-iterable: yields each configured fetch message
  fetch(_selected: unknown, _opts: unknown): AsyncIterable<FetchMsg> {
    const msgs = imap.fetchMsgs;
    return {
      async *[Symbol.asyncIterator]() {
        for (const m of msgs) {
          yield m;
        }
      },
    };
  }

  async fetchOne(_uid: number, opts: unknown, _options: unknown): Promise<FetchMsg | null> {
    imap.fetchOneArgs.push(opts);
    return imap.fetchOneResult;
  }

  async logout(): Promise<void> {
    imap.logoutCalls += 1;
  }
}

mock.module("imapflow", {
  namedExports: {
    ImapFlow: FakeImapFlow,
  },
});

// ── Mock nodemailer: default export with createTransport ──────────────────────

const nodemailerDefault = {
  createTransport(_opts: unknown) {
    return {
      async sendMail(mail: Record<string, unknown>): Promise<{ messageId: string }> {
        smtp.sendMailCalls += 1;
        smtp.lastSendMail = mail;
        if (smtp.sendThrows) throw new Error("smtp send failed");
        return { messageId: smtp.messageId };
      },
    };
  },
};

mock.module("nodemailer", {
  defaultExport: nodemailerDefault,
});

// ── Dynamic import helper: fresh module each call (cache-busting suffix) ───────

interface EmailModule {
  executeEmailTool(toolName: string, input: Record<string, unknown>): Promise<string>;
  sendEmailFromWorkflow(to: string, subject: string, body: string): Promise<string>;
}

async function loadModule(configured: boolean): Promise<EmailModule> {
  if (configured) {
    process.env.GMAIL_ADDRESS = "agent@gmail.com";
    process.env.GMAIL_APP_PASSWORD = "app-pass-secret";
  } else {
    delete process.env.GMAIL_ADDRESS;
    delete process.env.GMAIL_APP_PASSWORD;
  }
  const mod = (await import(
    `../lib/tools/email.js?t=${Date.now()}-${Math.random()}`
  )) as unknown as EmailModule;
  return mod;
}

function makeMsg(over: Partial<FetchMsg> = {}): FetchMsg {
  return {
    uid: 42,
    envelope: {
      from: [{ name: "Alice", address: "alice@example.com" }],
      to: [{ address: "agent@gmail.com" }],
      subject: "Hello there",
      date: new Date("2026-05-20T12:34:56.000Z"),
      messageId: "<orig-1@example.com>",
    },
    ...over,
  };
}

// ── executeEmailTool: dispatch + config guard ─────────────────────────────────

test("(1) executeEmailTool: unknown tool name → 'Unknown email tool' (config bypassed via switch default)", async () => {
  resetState();
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_does_not_exist", {});
  assert.equal(out, "Unknown email tool: email_does_not_exist");
});

test("(2) executeEmailTool: not configured → caught as 'Email error: Gmail not configured...'", async () => {
  resetState();
  const mod = await loadModule(false);
  const out = await mod.executeEmailTool("email_list_unread", {});
  assert.ok(out.startsWith("Email error: Gmail not configured"), `got: ${out}`);
  // checkConfigured throws before any IMAP connect attempt
  assert.equal(imap.connectCalls, 0);
});

test("(3) executeEmailTool: dependency throw is swallowed into 'Email error: <msg>'", async () => {
  resetState();
  imap.connectThrows = true;
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_list_unread", {});
  assert.equal(out, "Email error: imap connect failed");
  // connect was attempted, then logout still runs in finally
  assert.equal(imap.connectCalls, 1);
  assert.equal(imap.logoutCalls, 1);
});

// ── listUnread (via email_list_unread) ────────────────────────────────────────

test("(4) email_list_unread: no unread uids → 'No unread emails.'", async () => {
  resetState();
  imap.searchResult = [];
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_list_unread", {});
  assert.equal(out, "No unread emails.");
  // searched for seen:false; lock released; logged out
  assert.deepEqual(imap.searchArgs[0], { seen: false });
  assert.equal(imap.lockReleaseCalls, 1);
  assert.equal(imap.logoutCalls, 1);
});

test("(5) email_list_unread: formats lines for fetched messages + honors limit", async () => {
  resetState();
  imap.searchResult = [1, 2, 3];
  imap.fetchMsgs = [
    makeMsg({ uid: 3, envelope: { from: [{ address: "bob@x.com" }], subject: "Third", date: new Date("2026-05-21T00:00:00.000Z") } }),
  ];
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_list_unread", { limit: 1 });
  assert.equal(out, "[UID 3] 2026-05-21 From: bob@x.com - Third");
});

test("(6) email_list_unread: missing from/subject/date use fallbacks", async () => {
  resetState();
  imap.searchResult = [7];
  imap.fetchMsgs = [makeMsg({ uid: 7, envelope: {} })];
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_list_unread", {});
  assert.equal(out, "[UID 7]  From: unknown - (no subject)");
});

// ── readEmail (via email_read) ────────────────────────────────────────────────

test("(7) email_read: missing uid → 'Error: uid is required.' (no connect)", async () => {
  resetState();
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_read", {});
  assert.equal(out, "Error: uid is required.");
  assert.equal(imap.connectCalls, 0);
});

test("(8) email_read: parses headers, extracts plain body after header break", async () => {
  resetState();
  const raw = "Subject: Hi\r\nFrom: a\r\n\r\nThis is the plain body.";
  imap.fetchOneResult = makeMsg({
    uid: 42,
    envelope: {
      from: [{ name: "Alice", address: "alice@example.com" }],
      to: [{ address: "agent@gmail.com" }, { address: "cc@x.com" }],
      subject: "Hi",
      date: new Date("2026-05-20T12:00:00.000Z"),
    },
    source: Buffer.from(raw, "utf-8"),
  });
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_read", { uid: 42 });
  assert.match(out, /^From: Alice <alice@example.com>/);
  assert.match(out, /To: agent@gmail.com, cc@x.com/);
  assert.match(out, /Subject: Hi/);
  assert.match(out, /Date: 2026-05-20T12:00:00\.000Z/);
  assert.match(out, /This is the plain body\./);
});

test("(9) email_read: HTML body gets tags stripped", async () => {
  resetState();
  const raw = "Content-Type: text/html\r\n\r\n<html><body><p>Hello&nbsp;World</p></body></html>";
  imap.fetchOneResult = makeMsg({ source: Buffer.from(raw, "utf-8") });
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_read", { uid: 42 });
  assert.match(out, /Hello World/);
  assert.doesNotMatch(out, /<p>/);
  assert.doesNotMatch(out, /&nbsp;/);
});

test("(10) email_read: long body is truncated with marker", async () => {
  resetState();
  const big = "y".repeat(20000);
  const raw = `Subject: Big\r\n\r\n${big}`;
  imap.fetchOneResult = makeMsg({ source: Buffer.from(raw, "utf-8") });
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_read", { uid: 42 });
  assert.match(out, /\n\.\.\.\[truncated\]$/);
});

test("(11) email_read: no source → empty body, headers still rendered with fallbacks", async () => {
  resetState();
  imap.fetchOneResult = makeMsg({ envelope: {}, source: undefined });
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_read", { uid: 42 });
  assert.match(out, /From: unknown/);
  assert.match(out, /To: unknown/);
  assert.match(out, /Subject: \(no subject\)/);
  // body is empty → string ends right after the blank line
  assert.match(out, /\n\n$/);
});

// ── searchEmails (via email_search) ───────────────────────────────────────────

test("(12) email_search: missing query → 'Error: query is required.'", async () => {
  resetState();
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_search", {});
  assert.equal(out, "Error: query is required.");
  assert.equal(imap.connectCalls, 0);
});

test("(13) email_search: no matches → 'No emails matching \"...\".'", async () => {
  resetState();
  imap.searchResult = [];
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_search", { query: "invoice" });
  assert.equal(out, 'No emails matching "invoice".');
  assert.deepEqual(imap.searchArgs[0], { text: "invoice" });
});

test("(14) email_search: matches → formatted lines", async () => {
  resetState();
  imap.searchResult = [9];
  imap.fetchMsgs = [
    makeMsg({ uid: 9, envelope: { from: [{ address: "carol@x.com" }], subject: "Receipt", date: new Date("2026-04-01T00:00:00.000Z") } }),
  ];
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_search", { query: "receipt", limit: 5 });
  assert.equal(out, "[UID 9] 2026-04-01 From: carol@x.com - Receipt");
});

// ── sendEmail (via email_send) ────────────────────────────────────────────────

test("(15) email_send: missing required fields → validation error", async () => {
  resetState();
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_send", { to: "x@y.com", subject: "Hi" });
  assert.equal(out, "Error: to, subject, and body are required.");
  assert.equal(smtp.sendMailCalls, 0);
});

test("(16) email_send: success → confirmation with message id, cc forwarded", async () => {
  resetState();
  smtp.messageId = "<sent-7@gmail.com>";
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_send", { to: "x@y.com", subject: "Hi", body: "Body!", cc: "cc@z.com" });
  assert.equal(out, "Email sent to x@y.com. Message-ID: <sent-7@gmail.com>");
  assert.equal(smtp.sendMailCalls, 1);
  assert.equal(smtp.lastSendMail?.from, "agent@gmail.com");
  assert.equal(smtp.lastSendMail?.to, "x@y.com");
  assert.equal(smtp.lastSendMail?.cc, "cc@z.com");
  assert.equal(smtp.lastSendMail?.text, "Body!");
});

test("(17) email_send: empty cc → cc undefined in sendMail args", async () => {
  resetState();
  const mod = await loadModule(true);
  await mod.executeEmailTool("email_send", { to: "x@y.com", subject: "Hi", body: "Body!", cc: "" });
  assert.equal(smtp.lastSendMail?.cc, undefined);
});

test("(18) email_send: transport throws → 'Email error: smtp send failed'", async () => {
  resetState();
  smtp.sendThrows = true;
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_send", { to: "x@y.com", subject: "Hi", body: "Body!" });
  assert.equal(out, "Email error: smtp send failed");
});

// ── replyEmail (via email_reply) ──────────────────────────────────────────────

test("(19) email_reply: missing uid or body → validation error", async () => {
  resetState();
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_reply", { uid: 1 });
  assert.equal(out, "Error: uid and body are required.");
  assert.equal(imap.connectCalls, 0);
});

test("(20) email_reply: original not found (no from) → 'Could not find original email.'", async () => {
  resetState();
  imap.fetchOneResult = makeMsg({ envelope: {} });
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_reply", { uid: 5, body: "Thanks!" });
  assert.equal(out, "Error: Could not find original email.");
  // it connected/logged out for the fetch, but never sent
  assert.equal(imap.connectCalls, 1);
  assert.equal(smtp.sendMailCalls, 0);
});

test("(21) email_reply: success adds 'Re:' prefix + threading headers", async () => {
  resetState();
  smtp.messageId = "<reply-1@gmail.com>";
  imap.fetchOneResult = makeMsg({
    envelope: {
      from: [{ address: "dave@x.com" }],
      subject: "Project update",
      messageId: "<thread-root@x.com>",
    },
  });
  const mod = await loadModule(true);
  const out = await mod.executeEmailTool("email_reply", { uid: 5, body: "Got it." });
  assert.equal(out, "Reply sent to dave@x.com. Message-ID: <reply-1@gmail.com>");
  assert.equal(smtp.lastSendMail?.to, "dave@x.com");
  assert.equal(smtp.lastSendMail?.subject, "Re: Project update");
  assert.equal(smtp.lastSendMail?.inReplyTo, "<thread-root@x.com>");
  assert.equal(smtp.lastSendMail?.references, "<thread-root@x.com>");
});

test("(22) email_reply: subject already 'Re:' is not doubled; missing messageId → undefined headers", async () => {
  resetState();
  imap.fetchOneResult = makeMsg({
    envelope: {
      from: [{ address: "erin@x.com" }],
      subject: "Re: Already a reply",
      messageId: "",
    },
  });
  const mod = await loadModule(true);
  await mod.executeEmailTool("email_reply", { uid: 5, body: "ok" });
  assert.equal(smtp.lastSendMail?.subject, "Re: Already a reply");
  assert.equal(smtp.lastSendMail?.inReplyTo, undefined);
  assert.equal(smtp.lastSendMail?.references, undefined);
});

// ── sendEmailFromWorkflow (exported throw-wrapper) ────────────────────────────

test("(23) sendEmailFromWorkflow: success returns the confirmation string", async () => {
  resetState();
  smtp.messageId = "<wf-1@gmail.com>";
  const mod = await loadModule(true);
  const out = await mod.sendEmailFromWorkflow("a@b.com", "Subj", "Body");
  assert.equal(out, "Email sent to a@b.com. Message-ID: <wf-1@gmail.com>");
  assert.equal(smtp.sendMailCalls, 1);
});

test("(24) sendEmailFromWorkflow: validation error from sendEmail is rethrown", async () => {
  resetState();
  const mod = await loadModule(true);
  // empty body → sendEmail returns 'Error: ...' which the wrapper throws
  await assert.rejects(
    () => mod.sendEmailFromWorkflow("a@b.com", "Subj", ""),
    /Error: to, subject, and body are required\./,
  );
  assert.equal(smtp.sendMailCalls, 0);
});

test("(25) sendEmailFromWorkflow: not-configured propagates as a throw (checkConfigured)", async () => {
  resetState();
  const mod = await loadModule(false);
  await assert.rejects(
    () => mod.sendEmailFromWorkflow("a@b.com", "Subj", "Body"),
    /Gmail not configured/,
  );
});
