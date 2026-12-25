import { query } from "../db.js";
import { safeVoiceText } from "./audit.js";
import type { VoiceTurnInput } from "../../contracts/voice-turns.js";

/** Prior completed turns supply context only. Confirmations stay in their own executor. */
export async function voiceConversationHistory(
  request: Pick<VoiceTurnInput, "source" | "session_id">,
  execute: typeof query = query,
): Promise<Array<{ role: "user" | "assistant"; content: string }>> {
  if (!request.session_id) return [];
  const result = await execute<{ user_text: string; assistant_text: string }>(`
    SELECT prior.summary AS user_text, reply.summary AS assistant_text
    FROM voice_audit reply
    JOIN LATERAL (
      SELECT summary FROM voice_audit ask
      WHERE ask.source=reply.source AND ask.session_id=reply.session_id
        AND ask.event='request' AND ask.created_at <= reply.created_at
      ORDER BY ask.created_at DESC LIMIT 1
    ) prior ON true
    WHERE reply.source=$1 AND reply.session_id=$2 AND reply.event='outcome'
    ORDER BY reply.created_at DESC LIMIT 12
  `, [request.source, request.session_id]);
  return result.rows.reverse().flatMap(row => [
    { role: "user" as const, content: safeVoiceText(row.user_text, 800) },
    { role: "assistant" as const, content: safeVoiceText(row.assistant_text, 600) },
  ]);
}
