/**
 * Reads the Gmail account the owner connected with "Sign in with Google" (read only). Listings use the same line shape
 * as the IMAP email tools, with a GMAIL id in place of the UID, so Sandy's inbox summary reads both the same way.
 */
import { googleAccessToken } from "../security/google-connect.js";

const API = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
type Header = { name: string; value: string };

async function get<T>(url: string, token: string, fetcher: typeof fetch): Promise<T> {
  const response = await fetcher(url, { headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error("Gmail answered " + response.status);
  return await response.json() as T;
}

/** Messages matching a Gmail search, newest first; null when no Google account is connected. */
export async function gmailListing(search: string, limit: number, fetcher: typeof fetch = fetch): Promise<string | null> {
  const token = await googleAccessToken(fetcher);
  if (!token) return null;
  const list = await get<{ messages?: Array<{ id: string }> }>(API + "?" + new URLSearchParams({ q: search, maxResults: String(Math.min(Math.max(limit, 1), 20)) }), token, fetcher);
  const ids = (list.messages ?? []).map(message => message.id);
  if (!ids.length) return "No unread emails.";
  const metadata = "&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date";
  const messages = await Promise.all(ids.map(id => get<{ id: string; internalDate?: string; payload?: { headers?: Header[] } }>(API + "/" + encodeURIComponent(id) + "?format=metadata" + metadata, token, fetcher)));
  return messages.map(message => {
    const header = (name: string) => message.payload?.headers?.find(h => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
    const date = message.internalDate ? new Date(Number(message.internalDate)).toISOString().split("T")[0] : "";
    const from = header("From").replace(/^"?([^"<]*?)"?\s*<[^>]+>$/, "$1").trim() || "unknown";
    return `[GMAIL ${message.id}] ${date} From: ${from} - ${header("Subject") || "(no subject)"}`;
  }).join("\n");
}

export function gmailUnread(limit: number, fetcher: typeof fetch = fetch) { return gmailListing("is:unread in:inbox", limit, fetcher); }
export function gmailFrom(sender: string, limit: number, fetcher: typeof fetch = fetch) { return gmailListing("from:(" + sender.replace(/[()"]/g, "") + ")", limit, fetcher); }
