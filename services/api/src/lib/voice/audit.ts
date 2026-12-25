import { randomUUID } from "node:crypto";
import { query } from "../db.js";
import type { VoiceTurnInput } from "../../contracts/voice-turns.js";

export function safeVoiceText(value: string, max = 4000): string {
  return value.replace(/(?:sk-[A-Za-z0-9_-]{8,}|sck_[a-f0-9]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/gi, "[redacted]")
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, "[redacted]")
    .replace(/\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret)\s*[:=]\s*\S+/gi, "[redacted]")
    .replace(/[A-Za-z0-9_#-]{48,}/g, "[redacted]").slice(0, max);
}
function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[omitted]";
  if (typeof value === "string") return safeVoiceText(value);
  if (Array.isArray(value)) return value.slice(0, 30).map(item => sanitize(item, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).slice(0, 30).map(([key, item]) =>
    [key, /token|credential|password|secret|authorization/i.test(key) ? "[redacted]" : sanitize(item, depth + 1)]));
  return value;
}
export async function auditVoice(
  event: string, request: Pick<VoiceTurnInput, "source" | "session_id" | "trace_id">,
  summary: string, details: unknown = {}, outcome: string | null = null,
  confirmationId: string | null = null,
  execute: typeof query = query,
): Promise<void> {
  await execute(
    "INSERT INTO voice_audit(id,event,source,session_id,confirmation_id,summary,outcome,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)",
    [randomUUID(), event, request.source, request.session_id ?? null, confirmationId, safeVoiceText(summary, 800), outcome, JSON.stringify(sanitize(request.trace_id ? { ...(details && typeof details==="object" ? details : {value:details}),trace_id:request.trace_id } : details))],
  );
}
