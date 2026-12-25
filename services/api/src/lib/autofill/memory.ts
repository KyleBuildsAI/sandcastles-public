/**
 * Autofill memory + self-learning for the computer-use form filler.
 *
 *  - lookupFill(label): returns a KNOWN value for a field (exact normalized key,
 *    then best token-overlap match >= threshold). Returns null when there's no
 *    confident match, so the agent leaves the field blank and asks instead of
 *    inventing a value (this is the "doesn't hallucinate" guarantee).
 *  - saveFill(): auto-learns a new field -> value the first time it's entered,
 *    so next time it autofills.
 *  - recordFeedback(): a thumbs-down + comment; updates the value if a correction
 *    was given AND rewrites the agent's instruction policy from feedback.
 *  - getPolicy(): the evolving rulebook the agent is prompted with.
 */
import { query } from "../db.js";
import { logEvent } from "../observability/logger.js";
import { chatCompletion } from "../llm.js";

export function normalizeKey(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
}
function tokenSet(s: string): Set<string> {
  return new Set(normalizeKey(s).split(" ").filter((w) => w.length > 1));
}
function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  const inter = [...a].filter((x) => b.has(x)).length;
  return inter / new Set([...a, ...b]).size;
}

export interface FillMatch { value: string; field_label: string; field_key: string; score: number }

/** A known value for this field, or null if nothing confident is on record. */
export async function lookupFill(label: string): Promise<FillMatch | null> {
  const key = normalizeKey(label);
  const exact = await query<{ field_key: string; field_label: string; value: string }>(
    `UPDATE autofill_memory SET use_count = use_count + 1, updated_at = now()
     WHERE field_key = $1 RETURNING field_key, field_label, value`,
    [key],
  );
  if (exact.rows[0]) return { ...exact.rows[0], score: 1 };

  const all = await query<{ id: string; field_key: string; field_label: string; value: string }>(
    `SELECT id, field_key, field_label, value FROM autofill_memory`,
  );
  const qt = tokenSet(label);
  let best: { row: (typeof all.rows)[number]; score: number } | null = null;
  for (const row of all.rows) {
    const s = jaccard(qt, tokenSet(row.field_label));
    if (!best || s > best.score) best = { row, score: s };
  }
  if (best && best.score >= 0.6) {
    await query(`UPDATE autofill_memory SET use_count = use_count + 1, updated_at = now() WHERE id = $1`, [best.row.id]);
    return { value: best.row.value, field_label: best.row.field_label, field_key: best.row.field_key, score: best.score };
  }
  return null;
}

export async function saveFill(opts: { label: string; value: string; type?: string; source?: string }): Promise<{ field_key: string; created: boolean }> {
  const key = normalizeKey(opts.label);
  const r = await query<{ inserted: boolean }>(
    `INSERT INTO autofill_memory (field_key, field_label, value, field_type, source)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (field_key) DO UPDATE SET
       value = EXCLUDED.value, field_label = EXCLUDED.field_label,
       field_type = EXCLUDED.field_type, source = EXCLUDED.source, updated_at = now()
     RETURNING (xmax = 0) AS inserted`,
    [key, opts.label, opts.value, opts.type ?? "text", opts.source ?? "user"],
  );
  return { field_key: key, created: r.rows[0]?.inserted ?? false };
}

export async function listFills() {
  return (await query(
    `SELECT id, field_key, field_label, value, field_type, source, use_count, updated_at
     FROM autofill_memory ORDER BY use_count DESC, updated_at DESC`,
  )).rows;
}
export async function deleteFill(id: string): Promise<void> {
  await query(`DELETE FROM autofill_memory WHERE id = $1`, [id]);
}

export async function getPolicy(): Promise<string> {
  const r = await query<{ instructions: string }>(`SELECT instructions FROM autofill_policy WHERE id = 1`);
  return r.rows[0]?.instructions ?? "";
}
async function setPolicy(text: string): Promise<void> {
  await query(`UPDATE autofill_policy SET instructions = $1, updated_at = now() WHERE id = 1`, [text.slice(0, 8000)]);
}

/** Thumbs-down feedback. Learns the corrected value (if given) + rewrites policy. */
export async function recordFeedback(opts: { label?: string; wrongValue?: string; correctValue?: string; comment?: string }): Promise<{ policy: string; corrected: boolean }> {
  const key = opts.label ? normalizeKey(opts.label) : null;
  await query(
    `INSERT INTO autofill_feedback (field_key, field_label, wrong_value, correct_value, comment) VALUES ($1, $2, $3, $4, $5)`,
    [key, opts.label ?? null, opts.wrongValue ?? null, opts.correctValue ?? null, opts.comment ?? null],
  );
  let corrected = false;
  if (opts.label && opts.correctValue) {
    await saveFill({ label: opts.label, value: opts.correctValue, source: "correction" });
    corrected = true;
  }
  const policy = await rewritePolicy();
  return { policy, corrected };
}

/** Rewrite the agent's fill-policy from accumulated feedback (self-improvement). */
export async function rewritePolicy(): Promise<string> {
  const current = await getPolicy();
  const fb = (await query<{ field_label: string; wrong_value: string; correct_value: string; comment: string }>(
    `SELECT field_label, wrong_value, correct_value, comment FROM autofill_feedback ORDER BY created_at DESC LIMIT 40`,
  )).rows;
  if (fb.length === 0) return current;
  const fbText = fb.map((f) =>
    `- Field "${f.field_label ?? "?"}": filled "${f.wrong_value ?? ""}" which was wrong.` +
    `${f.correct_value ? ` Correct value: "${f.correct_value}".` : ""}${f.comment ? ` User note: ${f.comment}` : ""}`,
  ).join("\n");
  try {
    const resp = await chatCompletion(
      [
        { role: "system", content: `You maintain a concise rulebook for an automated web-form filler. Given the CURRENT rules and recent user corrections, output an UPDATED rulebook as a short bulleted list of durable, GENERAL rules (never one-off values). Merge or replace conflicting rules, keep it under 25 bullets, no preamble or closing. Every rule should prevent a mistake shown, and reinforce that when unsure the filler must leave the field blank and ask rather than invent data.` },
        { role: "user", content: `CURRENT RULES:\n${current || "(none yet)"}\n\nRECENT CORRECTIONS:\n${fbText}\n\nOutput only the updated rulebook.` },
      ],
      "claude-sonnet",
      { temperature: 0.2, maxTokens: 1000, costContext: "autofill-policy" },
    );
    const text = (resp.content ?? "").trim();
    if (text) {
      await setPolicy(text);
      await query(`UPDATE autofill_feedback SET applied = true WHERE applied = false`);
      logEvent("info", "autofill", `policy rewritten from ${fb.length} feedback item(s)`);
      return text;
    }
  } catch (e) {
    logEvent("warn", "autofill", `policy rewrite failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  return current;
}
