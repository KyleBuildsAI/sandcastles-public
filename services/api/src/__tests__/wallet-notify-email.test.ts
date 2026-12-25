/**
 * Wallet Guard low-balance email alerts (services/api/src/lib/wallet/notify-email.ts).
 *
 * Mocks db.js (the preferences lookup), mailer.js (SMTP send) and the
 * observability logger, then exercises the address validation and the
 * best-effort send behaviour (no-op when unconfigured, false-not-throw on
 * SMTP failure).
 */
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const state = {
  prefsEmail: null as string | null,
  mailerOn: true,
  sendThrows: false,
  sentTo: null as string | null,
  sentSubject: null as string | null,
};

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string) => {
      const s = sql.replace(/\s+/g, " ").trim();
      if (s.includes("wallet_alert_email") && s.includes("user_preferences")) {
        return { rows: [{ email: state.prefsEmail }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  },
});

mock.module("../lib/mailer.js", {
  namedExports: {
    mailerConfigured: () => state.mailerOn,
    sendEmail: async (opts: { to: string; subject: string; text: string }) => {
      if (state.sendThrows) throw new Error("smtp down");
      state.sentTo = opts.to;
      state.sentSubject = opts.subject;
    },
  },
});

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
});

const { getWalletAlertEmail, sendWalletAlertEmail } = await import("../lib/wallet/notify-email.js");

test("getWalletAlertEmail returns a valid configured address", async () => {
  state.prefsEmail = "me@example.com";
  assert.equal(await getWalletAlertEmail(), "me@example.com");
});

test("getWalletAlertEmail rejects unset / malformed addresses", async () => {
  state.prefsEmail = null;
  assert.equal(await getWalletAlertEmail(), null);
  state.prefsEmail = "not-an-email";
  assert.equal(await getWalletAlertEmail(), null);
  state.prefsEmail = "spaced @ bad";
  assert.equal(await getWalletAlertEmail(), null);
});

test("sendWalletAlertEmail sends when configured + address set", async () => {
  state.mailerOn = true; state.sendThrows = false; state.prefsEmail = "me@example.com"; state.sentTo = null;
  const ok = await sendWalletAlertEmail({ severity: "low", title: "Wallet low: OpenAI", message: "Balance is low." });
  assert.equal(ok, true);
  assert.equal(state.sentTo, "me@example.com");
  assert.match(state.sentSubject ?? "", /Wallet Guard: Wallet low: OpenAI/);
});

test("sendWalletAlertEmail no-ops when the mailer isn't configured", async () => {
  state.mailerOn = false; state.prefsEmail = "me@example.com";
  assert.equal(await sendWalletAlertEmail({ severity: "critical", title: "t", message: "m" }), false);
});

test("sendWalletAlertEmail returns false when no address is set", async () => {
  state.mailerOn = true; state.prefsEmail = null;
  assert.equal(await sendWalletAlertEmail({ severity: "low", title: "t", message: "m" }), false);
});

test("sendWalletAlertEmail returns false (never throws) when SMTP fails", async () => {
  state.mailerOn = true; state.prefsEmail = "me@example.com"; state.sendThrows = true;
  assert.equal(await sendWalletAlertEmail({ severity: "low", title: "t", message: "m" }), false);
});
