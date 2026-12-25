import { test } from "node:test";
import assert from "node:assert/strict";
import { issueLiveTicket, redeemLiveTicket, LIVE_TICKET_TTL_MS } from "../lib/browser-agent/live-tickets.js";

test("a live ticket opens only its own session, once, and only for two minutes", () => {
  const now = 1_000_000;
  const ticket = issueLiveTicket("session-a", now);
  assert.match(ticket, /^live_[A-Za-z0-9_-]{40,}$/);
  assert.equal(redeemLiveTicket(ticket, "session-b", now), false, "another session");
  assert.equal(redeemLiveTicket(ticket, "session-a", now), false, "spent by the wrong try");
  const fresh = issueLiveTicket("session-a", now);
  assert.equal(redeemLiveTicket(fresh, "session-a", now + 1000), true);
  assert.equal(redeemLiveTicket(fresh, "session-a", now + 2000), false, "single use");
  const old = issueLiveTicket("session-a", now);
  assert.equal(redeemLiveTicket(old, "session-a", now + LIVE_TICKET_TTL_MS + 1), false, "expired");
  assert.equal(redeemLiveTicket("eyJhbGciOi.jwt.token", "session-a", now), false, "not a ticket");
});
