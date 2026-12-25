/**
 * Headhunter experience memory: what the candidate actually has (and doesn't
 * have) experience with. Populated by answering the questions Headhunter asks
 * during tailoring, and editable directly. Resume tailoring reads this so it
 * foregrounds real strengths and never invents a skill the candidate lacks.
 */
import { query } from "../db.js";

export type HasExperience = "yes" | "no" | "some" | "unknown";
const ALLOWED_HAS = new Set<HasExperience>(["yes", "no", "some", "unknown"]);
const ALLOWED_SOURCE = new Set(["asked", "manual", "resume"]);

export interface ExperienceFact {
  id: string;
  topic: string;
  label: string;
  has_experience: HasExperience;
  years: number | null;
  detail: string | null;
  source: string;
  created_at: string;
  updated_at: string;
}

function rowToFact(r: Record<string, unknown>): ExperienceFact {
  return {
    id: String(r.id),
    topic: String(r.topic),
    label: String(r.label),
    has_experience: (r.has_experience as HasExperience) ?? "unknown",
    years: r.years == null ? null : Number(r.years),
    detail: (r.detail as string) ?? null,
    source: String(r.source),
    created_at: (r.created_at as Date).toISOString(),
    updated_at: (r.updated_at as Date).toISOString(),
  };
}

export async function listExperience(): Promise<ExperienceFact[]> {
  const r = await query<Record<string, unknown>>(
    `SELECT * FROM headhunter_experience
     ORDER BY CASE has_experience WHEN 'no' THEN 0 ELSE 1 END, lower(label)`);
  return r.rows.map(rowToFact);
}

export interface UpsertExperienceInput {
  topic: string;
  label?: string;
  has_experience?: HasExperience;
  years?: number | null;
  detail?: string | null;
  source?: string;
}

/** Insert or update a fact by normalized topic. Returns the stored fact. */
export async function upsertExperience(input: UpsertExperienceInput): Promise<ExperienceFact> {
  const topic = input.topic.trim().slice(0, 120);
  if (!topic) throw new Error("topic is required");
  const label = (input.label?.trim() || topic).slice(0, 120);
  const has = ALLOWED_HAS.has(input.has_experience as HasExperience) ? input.has_experience : "unknown";
  const years = input.years == null || Number.isNaN(Number(input.years)) ? null : Number(input.years);
  const detail = input.detail ? String(input.detail).slice(0, 2000) : null;
  const source = ALLOWED_SOURCE.has(input.source ?? "") ? input.source : "asked";

  const r = await query<Record<string, unknown>>(
    `INSERT INTO headhunter_experience (topic, label, has_experience, years, detail, source)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (lower(topic)) DO UPDATE SET
       label = EXCLUDED.label,
       has_experience = EXCLUDED.has_experience,
       years = EXCLUDED.years,
       detail = EXCLUDED.detail,
       source = EXCLUDED.source,
       updated_at = now()
     RETURNING *`,
    [topic, label, has, years, detail, source]);
  return rowToFact(r.rows[0]);
}

export async function deleteExperience(id: string): Promise<boolean> {
  const r = await query(`DELETE FROM headhunter_experience WHERE id = $1`, [id]);
  return ((r as { rowCount: number }).rowCount ?? 0) > 0;
}

/**
 * Render the memory for a tailoring prompt: an explicit "has" list and a
 * "does NOT have - never claim these" list. This is the guardrail that keeps
 * tailoring honest.
 */
export function formatExperienceForPrompt(facts: ExperienceFact[]): string {
  const has = facts.filter((f) => f.has_experience === "yes" || f.has_experience === "some");
  const lacks = facts.filter((f) => f.has_experience === "no");
  const lines: string[] = [];
  if (has.length > 0) {
    lines.push("CONFIRMED experience (safe to foreground; use the real detail):");
    for (const f of has) {
      const bits = [f.label];
      if (f.years != null) bits.push(`${f.years} yr${f.years === 1 ? "" : "s"}`);
      if (f.has_experience === "some") bits.push("limited");
      if (f.detail) bits.push(`- ${f.detail}`);
      lines.push(`  - ${bits.join(" ")}`);
    }
  }
  if (lacks.length > 0) {
    lines.push("");
    lines.push("The candidate does NOT have experience with these - NEVER add, imply, or inflate them:");
    for (const f of lacks) lines.push(`  - ${f.label}`);
  }
  return lines.join("\n");
}

/** Topics we already have an answer for (normalized), to avoid re-asking. */
export function knownTopics(facts: ExperienceFact[]): Set<string> {
  return new Set(facts.filter((f) => f.has_experience !== "unknown").map((f) => f.topic.trim().toLowerCase()));
}
