/**
 * Resume-vs-job scoring. Ports the OpenClaw matcher.py contract but runs on
 * SandCastles' own chatCompletion (LiteLLM) so it needs no OpenAI key and gets
 * reliable JSON via jsonMode.
 */
import { chatCompletion } from "../llm.js";
import type { RawJob, ScoreResult } from "./types.js";

// Cheap+fast model for scoring dozens of jobs per run. Exported so the
// model-transparency endpoint reports the real model, not a guess.
export const HEADHUNTER_SCORE_MODEL = "claude-haiku";

const SYSTEM_PROMPT = `You are a career-matching assistant. Given a job description and a resume, you must:
1. Extract the key requirements from the job description (skills, experience, education, certifications).
2. Compare them against the resume.
3. Produce a match score from 0 to 100 reflecting how well the candidate fits.
4. Explain your reasoning concisely.

Respond with ONLY a single valid JSON object and nothing else (no markdown, no prose, no code fences), in this exact shape:
{"score": <int 0-100>, "explanation": "<2-3 sentences>", "extracted_requirements": ["..."], "matching_skills": ["..."], "missing_skills": ["..."]}`;

function clampScore(v: unknown): number {
  const n = typeof v === "number" ? v : parseInt(String(v ?? "0"), 10);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function asStrings(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x)).filter(Boolean).slice(0, 20);
}

export async function scoreJob(job: RawJob, resumeText: string, model?: string): Promise<ScoreResult> {
  const user = `## Job Listing
**Title:** ${job.title}
**Company:** ${job.company}
**Location:** ${job.location}
**Salary:** ${job.salary || "Not specified"}

**Description:**
${job.description.slice(0, 8000)}

---

## Resume

${resumeText.slice(0, 8000)}`;

  // NB: not jsonMode - that prefills an assistant "{" turn, which the current
  // Anthropic models reject ("does not support assistant message prefill").
  // We prompt strictly for JSON and parse defensively instead. Haiku is cheap
  // and fast for scoring dozens of jobs per run.
  const resp = await chatCompletion(
    [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: user },
    ],
    model || HEADHUNTER_SCORE_MODEL,
    { temperature: 0.3, maxTokens: 800, costContext: "headhunter-score" },
  );

  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(resp.content || "{}");
  } catch {
    // jsonMode should guarantee JSON, but be defensive.
    const m = (resp.content || "").match(/\{[\s\S]*\}/);
    data = m ? (JSON.parse(m[0]) as Record<string, unknown>) : {};
  }

  return {
    score: clampScore(data.score),
    explanation: String(data.explanation || "No explanation provided."),
    extracted_requirements: asStrings(data.extracted_requirements),
    matching_skills: asStrings(data.matching_skills),
    missing_skills: asStrings(data.missing_skills),
  };
}
