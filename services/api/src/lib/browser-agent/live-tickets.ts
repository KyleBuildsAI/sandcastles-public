/**
 * Single-use tickets that open the live view of one browser session, for the Sandy app: the owner takes over
 * Sandy's browser inside the app (2026-10-29) without being handed a SandCastles login. A ticket is bound to one
 * session, works once, and expires after two minutes; it grants nothing else.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";

export const LIVE_TICKET_TTL_MS = 120_000;
const tickets = new Map<string, { sessionId: string; expires: number }>();

function sweep(now: number): void {
  for (const [ticket, entry] of tickets) if (entry.expires <= now) tickets.delete(ticket);
}

export function issueLiveTicket(sessionId: string, now = Date.now()): string {
  sweep(now);
  const ticket = "live_" + randomBytes(32).toString("base64url");
  tickets.set(ticket, { sessionId, expires: now + LIVE_TICKET_TTL_MS });
  return ticket;
}

/** True once for a live, unexpired ticket issued for exactly this session; the ticket is spent either way. */
export function redeemLiveTicket(ticket: string, sessionId: string, now = Date.now()): boolean {
  if (!ticket.startsWith("live_")) return false;
  const entry = tickets.get(ticket);
  tickets.delete(ticket);
  if (!entry || entry.expires <= now) return false;
  const a = Buffer.from(entry.sessionId), b = Buffer.from(sessionId);
  return a.length === b.length && timingSafeEqual(a, b);
}
