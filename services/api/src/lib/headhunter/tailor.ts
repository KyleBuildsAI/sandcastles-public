/**
 * On-request tailoring. Two separate generators so we never spend tokens on a
 * cover letter unless the user explicitly asks for one:
 *
 *   tailorResume()   - reframes the candidate's REAL experience into 5-7
 *                      highlights for a specific job. Cheap; used by the manual
 *                      "Tailor" button and by auto-prepare.
 *   writeCoverLetter() - a full cover letter. ONLY runs on an explicit request.
 *
 * Both use a quality model (weak models hallucinate experience) and never
 * invent experience the resume doesn't support.
 */
import { chatCompletion } from "../llm.js";
import type { StoredJob } from "./store.js";
import { type ExperienceFact, formatExperienceForPrompt, knownTopics } from "./experience.js";

export const HEADHUNTER_TAILOR_MODEL = "claude-sonnet";

function jobBlock(job: StoredJob, targetRole: string): string {
  return `## Target role: ${targetRole || job.title}

## Job posting
Title: ${job.title}
Company: ${job.company}
Location: ${job.location}
${job.salary ? `Salary: ${job.salary}\n` : ""}Description:
${job.description.slice(0, 7000)}`;
}

const RESUME_SYSTEM = `You are an expert career writer. Given a job posting and the candidate's resume, produce tailored resume highlights: 5-7 bullet points that reframe the candidate's REAL experience to foreground what THIS job asks for.

Hard rules: never invent experience, employers, titles, or metrics not present in the resume. If the resume lacks something the job wants, emphasize adjacent real strengths instead of fabricating. Output only the bullet points, nothing else.`;

const COVER_SYSTEM = `You are an expert career writer. Given a job posting and the candidate's resume, write a tailored cover letter: 3-4 short, specific paragraphs, first person as the candidate, concrete matches to THIS role's requirements, confident but not boastful, no filler ("I am excited to apply"), no placeholders.

Hard rules: never invent experience, employers, titles, or metrics not present in the resume. Use the candidate's real name and details from the resume. Output only the cover letter, nothing else.`;

export async function tailorResume(job: StoredJob, resumeText: string, targetRole: string, model?: string): Promise<string> {
  const resp = await chatCompletion(
    [
      { role: "system", content: RESUME_SYSTEM },
      { role: "user", content: `${jobBlock(job, targetRole)}\n\n## Candidate resume\n${resumeText.slice(0, 8000)}` },
    ],
    model || HEADHUNTER_TAILOR_MODEL,
    { temperature: 0.5, maxTokens: 900, costContext: "headhunter-tailor-resume" },
  );
  return (resp.content ?? "").trim();
}

export async function writeCoverLetter(job: StoredJob, resumeText: string, targetRole: string, model?: string): Promise<string> {
  const resp = await chatCompletion(
    [
      { role: "system", content: COVER_SYSTEM },
      { role: "user", content: `${jobBlock(job, targetRole)}\n\n## Candidate resume\n${resumeText.slice(0, 8000)}` },
    ],
    model || HEADHUNTER_TAILOR_MODEL,
    { temperature: 0.6, maxTokens: 1200, costContext: "headhunter-cover-letter" },
  );
  return (resp.content ?? "").trim();
}

// ─── Gap questions: what to ask before tailoring ────────────────────────────

export interface GapQuestion { topic: string; label: string; question: string }

const QUESTIONS_SYSTEM = `You help a candidate tailor their resume honestly. Given a job's requirements, the candidate's resume, and what we already know about their experience, find the requirements where we CANNOT tell from the resume whether the candidate has real experience - and ask about those.

Ask only about concrete, checkable skills/tools/technologies/domains this specific job wants. Do NOT ask about things clearly present in the resume, or things we already know. Prefer "how many years of experience do you have with X?" phrasing.

Output ONLY a JSON array (no prose, no code fence) of 0-6 objects:
{ "topic": "short normalized key, lowercase (e.g. kubernetes)", "label": "Display Name (e.g. Kubernetes)", "question": "the question to ask the candidate" }
If there are no genuine gaps, return [].`;

export async function generateGapQuestions(
  job: StoredJob,
  resumeText: string,
  facts: ExperienceFact[],
): Promise<GapQuestion[]> {
  const known = knownTopics(facts);
  const reqs = [...job.missing_skills, ...job.extracted_requirements].filter(Boolean);
  const context = `## Job requirements the scorer extracted
${reqs.length ? reqs.map((r) => `- ${r}`).join("\n") : "(none extracted)"}

## What we already know (do NOT re-ask these)
${facts.length ? facts.map((f) => `- ${f.label}: ${f.has_experience}${f.years != null ? ` (${f.years} yrs)` : ""}`).join("\n") : "(nothing yet)"}

## Candidate resume
${resumeText.slice(0, 8000)}`;

  const resp = await chatCompletion(
    [
      { role: "system", content: QUESTIONS_SYSTEM },
      { role: "user", content: `${jobBlock(job, job.title)}\n\n${context}` },
    ],
    HEADHUNTER_TAILOR_MODEL,
    { temperature: 0.3, maxTokens: 700, costContext: "headhunter-gap-questions" },
  );

  let raw = (resp.content ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];

  const out: GapQuestion[] = [];
  const seen = new Set<string>();
  for (const item of parsed as Array<Record<string, unknown>>) {
    const topic = typeof item.topic === "string" ? item.topic.trim().toLowerCase() : "";
    const label = typeof item.label === "string" ? item.label.trim() : topic;
    const question = typeof item.question === "string" ? item.question.trim() : "";
    if (!topic || !question) continue;
    if (known.has(topic) || seen.has(topic)) continue; // never re-ask an answered topic
    seen.add(topic);
    out.push({ topic: topic.slice(0, 120), label: label.slice(0, 120), question: question.slice(0, 400) });
    if (out.length >= 6) break;
  }
  return out;
}

// ─── Full tailored resume, grounded in the experience memory ────────────────

const FULL_RESUME_SYSTEM = `You are an expert resume writer. Rewrite the candidate's resume, tailored to a specific job, so it foregrounds their most relevant REAL experience.

Absolute rules:
- Use ONLY experience that appears in the candidate's resume or the CONFIRMED experience list. Never add, imply, or inflate anything else.
- Anything in the "does NOT have" list must never appear as a skill or accomplishment. You may omit it entirely.
- Keep all facts truthful: real employers, titles, dates, and metrics from the resume. Reorder, reword, and re-emphasize - do not fabricate.
- Keep it complete and ready to use: contact line, a short summary, skills, experience with bullet points, education - matching what the original resume contains.

Output the full tailored resume in clean Markdown, and nothing else.`;

export async function tailorFullResume(
  job: StoredJob,
  resumeText: string,
  targetRole: string,
  facts: ExperienceFact[],
): Promise<string> {
  const memory = formatExperienceForPrompt(facts);
  const user = `${jobBlock(job, targetRole)}

## What we know about the candidate's experience
${memory || "(no extra notes - rely on the resume alone)"}

## Candidate's current resume
${resumeText.slice(0, 12000)}`;

  const resp = await chatCompletion(
    [
      { role: "system", content: FULL_RESUME_SYSTEM },
      { role: "user", content: user },
    ],
    HEADHUNTER_TAILOR_MODEL,
    { temperature: 0.4, maxTokens: 3000, costContext: "headhunter-tailor-full" },
  );
  return (resp.content ?? "").trim();
}
