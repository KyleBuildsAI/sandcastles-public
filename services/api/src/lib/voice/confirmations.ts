import { createHash, randomBytes, randomUUID } from "node:crypto";
import pool, { query } from "../db.js";
import { auditVoice, safeVoiceText } from "./audit.js";
import type { VoiceDecisionData, VoiceTurnInput, VoiceTurnResponse, VoiceConfirmInput } from "../../contracts/voice-turns.js";
import type { FrozenVoiceJob } from "./jobs.js";

import type {BrowserPlanData} from "../browser-agent/sandy-targets.js";

export type PreparedOperation =
  | { kind: "browser"; plan: BrowserPlanData }
  | { kind: "job"; job: FrozenVoiceJob }
  | { kind: "action"; name: string; args: Record<string, unknown>; manifest_hash: string };
export interface ConfirmationRecord {
  id: string; source: VoiceTurnInput["source"]; session_id: string;
  request: VoiceTurnInput; decision: VoiceDecisionData; prepared: PreparedOperation;
  summary: string; expires_at: string;
}
export class ConfirmationError extends Error {}
function hash(token: string): string { return createHash("sha256").update(token).digest("hex"); }

export async function supersedeConfirmations(request: VoiceTurnInput): Promise<void> {
  if (!request.session_id) return;
  await query("UPDATE voice_confirmations SET status='superseded',consumed_at=now() WHERE source=$1 AND session_id=$2 AND status='pending'", [request.source, request.session_id]);
}
export async function issueConfirmation(original: VoiceTurnInput, decision: VoiceDecisionData, prepared: PreparedOperation, summary: string): Promise<VoiceTurnResponse> {
  const request = { ...original, session_id: original.session_id ?? randomUUID() };
  const token = randomBytes(32).toString("base64url"), id = randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["voice-confirm:" + request.source + ":" + request.session_id]);
    await client.query("UPDATE voice_confirmations SET status='superseded',consumed_at=now() WHERE source=$1 AND session_id=$2 AND status='pending'", [request.source, request.session_id]);
    const row = await client.query<{ expires_at: Date }>(
      "INSERT INTO voice_confirmations(id,token_hash,source,session_id,request,decision,prepared,summary) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8) RETURNING expires_at",
      [id, hash(token), request.source, request.session_id, JSON.stringify(request), JSON.stringify(decision), JSON.stringify(prepared), safeVoiceText(summary, 500)]);
    await auditVoice("confirmation_requested", request, summary, { decision, trust_scope: "once" }, "pending", id, (sql, args) => client.query(sql, args));
    await client.query("COMMIT");
    return { speech: safeVoiceText(summary, 450) + ' Say "yes, confirm" or tap Confirm within 60 seconds.',
      needs_confirmation: true, confirm_token: token, confirm_expires_at: new Date(row.rows[0].expires_at).toISOString(), session_id: request.session_id };
  } catch (error) { if (!(error instanceof ConfirmationError)) await client.query("ROLLBACK").catch(() => {}); throw error; }
  finally { client.release(); }
}
export async function consumeConfirmation(input: VoiceConfirmInput | { approve: boolean; source: VoiceTurnInput["source"]; session_id: string }): Promise<ConfirmationRecord> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const tokenHash = "confirm_token" in input ? hash(input.confirm_token) : null;
    const result = await client.query<ConfirmationRecord>(
      "UPDATE voice_confirmations SET status=$1,consumed_at=now() " +
      "WHERE token_hash=COALESCE($2,(SELECT token_hash FROM voice_confirmations WHERE source=$3 AND session_id=$4 AND status='pending' AND expires_at>now() ORDER BY created_at DESC LIMIT 1)) " +
      "AND source=$3 AND session_id=$4 AND status='pending' AND expires_at>now() RETURNING id,source,session_id,request,decision,prepared,summary,expires_at",
      [input.approve ? "approved" : "declined", tokenHash, input.source, input.session_id]);
    const record = result.rows[0];
    if (!record) {
      await auditVoice("confirmation_rejected", input, "Confirmation expired, used, or did not match this session.", {}, "rejected", null, (sql, args) => client.query(sql, args));
      await client.query("COMMIT");
      throw new ConfirmationError("That confirmation has expired, was already used, or belongs to another session. Please ask again.");
    }
    await auditVoice(input.approve ? "confirmation_approved" : "confirmation_declined", input, record.summary, { trust_scope: "once" },
      input.approve ? "approved" : "declined", record.id, (sql, args) => client.query(sql, args));
    await client.query("COMMIT");
    return record;
  } catch (error) { if (!(error instanceof ConfirmationError)) await client.query("ROLLBACK").catch(() => {}); throw error; }
  finally { client.release(); }
}
