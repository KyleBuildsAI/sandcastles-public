/**
 * Interview practice - generate role-specific interview questions from a job
 * description or a title/type, and grade a candidate's answer (typed or a voice
 * transcript) out of 5.0 with strengths, improvements, and a model answer.
 */
import { Router } from "express";
import { chatCompletion } from "../lib/llm.js";

const router = Router();

function extractJson<T>(text: string, fallback: T): T {
  try {
    const m = text.match(/\[[\s\S]*\]|\{[\s\S]*\}/);
    return m ? (JSON.parse(m[0]) as T) : fallback;
  } catch { return fallback; }
}

// Generate interview questions for a role + interview type.
router.post("/v1/interview/questions", async (req, res) => {
  const b = (req.body ?? {}) as { jobDescription?: string; jobTitle?: string; interviewType?: string; difficulty?: string; count?: number };
  const jd = (b.jobDescription ?? "").slice(0, 6000).trim();
  const title = (b.jobTitle ?? "").slice(0, 200).trim();
  const type = (b.interviewType ?? "mixed").slice(0, 40);
  const difficulty = (b.difficulty ?? "medium").slice(0, 20);
  const count = Math.min(Math.max(Number(b.count) || 6, 1), 12);
  if (!jd && !title) { res.status(400).json({ error: "Provide a job description or a job title." }); return; }
  try {
    const resp = await chatCompletion(
      [
        { role: "system", content: `You are an expert technical + behavioral interviewer. Generate exactly ${count} realistic interview questions for the role, matching the requested interview type (mix categories if "mixed") and the requested difficulty. Return ONLY a JSON array, no prose: [{"question":"...","category":"behavioral|technical|system-design|situational|screening|culture"}].` },
        { role: "user", content: `Interview type: ${type}\nDifficulty: ${difficulty}\n${title ? `Role: ${title}\n` : ""}${jd ? `Job description:\n${jd}` : ""}` },
      ],
      "claude-sonnet",
      { temperature: 0.6, maxTokens: 1600, costContext: "interview-questions" },
    );
    const arr = extractJson<Array<{ question: string; category?: string }>>(resp.content ?? "", []);
    const questions = arr.filter((q) => q && q.question).slice(0, count).map((q, i) => ({
      id: `${Date.now()}-${i}`, question: q.question, category: q.category || type,
    }));
    if (questions.length === 0) { res.status(502).json({ error: "Could not generate questions, try again." }); return; }
    res.json({ questions });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// Grade one answer (text or voice transcript) out of 5.0.
router.post("/v1/interview/grade", async (req, res) => {
  const b = (req.body ?? {}) as { question?: string; answer?: string; role?: string; category?: string };
  const question = (b.question ?? "").slice(0, 2000).trim();
  const answer = (b.answer ?? "").slice(0, 8000).trim();
  const role = (b.role ?? "").slice(0, 200).trim();
  if (!question || !answer) { res.status(400).json({ error: "question and answer are required" }); return; }
  try {
    const resp = await chatCompletion(
      [
        { role: "system", content: `You are a rigorous, fair interview coach. Grade the candidate's answer to the interview question. Return ONLY JSON, no prose: {"score": <number 0.0 to 5.0, ONE decimal place>, "verdict": "one honest sentence", "strengths": ["short bullet", ...], "improvements": ["specific, actionable bullet", ...], "model_answer": "a concise strong example answer (3-6 sentences)", "followup": "a natural follow-up question a real interviewer would ask next to probe deeper"}. Reward structure (STAR for behavioral: Situation, Task, Action, Result), concrete evidence, relevance, and clarity; for technical answers reward correctness and tradeoff reasoning. Penalize vagueness, rambling, and off-topic answers. The answer may be an imperfect voice transcript - grade the substance, not transcription artifacts, but DO note in improvements if it rambles or lacks structure.` },
        { role: "user", content: `${role ? `Role: ${role}\n` : ""}${b.category ? `Question type: ${b.category}\n` : ""}Question: ${question}\n\nCandidate answer:\n${answer}` },
      ],
      "claude-sonnet",
      { temperature: 0.3, maxTokens: 1200, costContext: "interview-grade" },
    );
    const g = extractJson<{ score?: number; verdict?: string; strengths?: string[]; improvements?: string[]; model_answer?: string; followup?: string }>(
      resp.content ?? "", {},
    );
    let score = Number(g.score);
    if (!isFinite(score)) score = 0;
    score = Math.max(0, Math.min(5, Math.round(score * 10) / 10));
    res.json({
      score,
      verdict: g.verdict ?? "",
      strengths: Array.isArray(g.strengths) ? g.strengths.slice(0, 6) : [],
      improvements: Array.isArray(g.improvements) ? g.improvements.slice(0, 6) : [],
      model_answer: g.model_answer ?? "",
      followup: g.followup ?? "",
    });
  } catch (e) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

export default router;
