/**
 * Chapter 30 - Clarification Engine (Phase 1).
 *
 * Sits between the Interface Layer and the existing planner. A
 * Haiku-tier (assistantTier:"fast") model call answers the four
 * §A.2 questions about the request - goal clear, scope bounded,
 * sources implied, sensitive ops involved - and emits a confidence
 * score + ambiguity list. When confidence is below threshold, a
 * batch of clarifying questions (capped at 3, multiple-choice
 * preferred) is returned for the user.
 *
 * Memory pre-check: every ambiguity is run through
 *   memory/fact-search.getRelevantFacts()
 * BEFORE the model call. If a relevant fact resolves the ambiguity
 * (cosine similarity ≥ MEMORY_RESOLUTION_THRESHOLD), that ambiguity
 * is dropped from the list and confidence is bumped accordingly.
 *
 * Caps (Section A.8):
 *   - Confidence threshold: 0.75 (per-project config falls back to global)
 *   - Max rounds: 2
 *   - Max questions per round: 3
 *
 * After 2 rounds still under threshold, the engine returns
 * shouldProceedToPlan=true with bestEffortLowConfidence=true so
 * the Plan Card surfaces a "low confidence" badge to the user.
 *
 * The contract is intentionally pure-data on the boundary so it's
 * trivial to unit-test against a mocked llm + fact-search layer.
 */
import { chatCompletion } from "../llm.js"
import { estimateTextTokens } from "../token-estimate.js"
import { query } from "../db.js"
import { logEvent } from "../observability/logger.js"

// ── Public types ───────────────────────────────────────────────────────────

export interface NormalizedRequest {
  /** The raw prompt the user sent (already normalized by Interface Layer). */
  prompt: string
  /** Active task id - used to persist clarification rounds. */
  taskId: string
  /** Optional project context - drives per-project config + privacy scope. */
  projectId?: string | null
  /** Yolo mode bypasses Phases 1-3 (still locked at Tier 3 per spec). */
  yolo?: boolean
  /** Privacy tag from the request. Required → memory pre-check stays local. */
  privacy?: "required" | "preferred"
}

export interface QuestionOption {
  label: string
  value: string
}

export interface Question {
  id: string
  text: string
  /** null = free-text only. Spec requires 2-4 options when type permits. */
  options: QuestionOption[] | null
}

export interface ClarificationResult {
  /** 0.0 → 1.0. Above threshold ⇒ proceed straight to plan. */
  confidence: number
  /** Free-text descriptions of every remaining ambiguity. */
  ambiguities: string[]
  /** null when confidence ≥ threshold OR after 2 rounds (best-effort). */
  questions: Question[] | null
  /** True when caller should advance to Phase 2 (Plan). */
  shouldProceedToPlan: boolean
  /** Set when forced through after 2 rounds with low confidence. */
  bestEffortLowConfidence?: boolean
  /** Round number that produced this result (1 or 2). */
  roundNumber: number
}

// ── Tunables (env-overridable so prod can tweak without redeploying) ───────

const CONFIDENCE_THRESHOLD_DEFAULT = 0.75
const CONFIDENCE_THRESHOLD = parseFloat(
  process.env.CLARIFY_CONFIDENCE_THRESHOLD ?? String(CONFIDENCE_THRESHOLD_DEFAULT),
)
const MAX_ROUNDS = parseInt(process.env.CLARIFY_MAX_ROUNDS ?? "2", 10)
const MAX_QUESTIONS_PER_ROUND = parseInt(process.env.CLARIFY_MAX_QUESTIONS ?? "3", 10)
/** Cosine-similarity floor for "this fact is relevant enough to resolve". */
const MEMORY_RESOLUTION_THRESHOLD = parseFloat(
  process.env.CLARIFY_MEMORY_RESOLUTION_THRESHOLD ?? "0.78",
)
/** Bump applied per ambiguity that memory resolves before the model call. */
const MEMORY_RESOLUTION_BUMP = 0.06

// ── Per-project config lookup with global fallback ─────────────────────────

async function getProjectConfidenceThreshold(projectId?: string | null): Promise<number> {
  if (!projectId) return CONFIDENCE_THRESHOLD
  try {
    const r = await query<{ value: string }>(
      `SELECT value FROM core_memory
       WHERE category = 'project_config'
         AND key = $1
       LIMIT 1`,
      [`clarify_confidence_threshold:${projectId}`],
    )
    if (r.rows.length > 0) {
      const v = parseFloat(r.rows[0].value)
      if (!Number.isNaN(v) && v >= 0 && v <= 1) return v
    }
  } catch {
    // core_memory query failed for any reason - fall through to global.
  }
  return CONFIDENCE_THRESHOLD
}

// ── System prompt (the four A.2 questions) ─────────────────────────────────

const SYSTEM_PROMPT = `You are the Clarification Pass for SandCastles - a fast, cheap model
that decides whether a user's request is clear enough to plan reliably,
or whether the system needs to ask the user for clarification BEFORE
the planner spawns sub-agents.

Evaluate the request against these four questions:

  1. Is the GOAL clear? Does the request specify what success looks like?
  2. Is the SCOPE bounded? Are inputs, outputs, and constraints well-defined?
  3. Are SOURCES implied or specified? If research is involved, does the
     user trust specific sources or want them chosen?
  4. Are SENSITIVE OPERATIONS involved? Will this touch money, data
     deletion, external messages, or production systems?

Return ONLY a JSON object with EXACTLY this shape:

{
  "confidence": <number 0.0 to 1.0>,
  "ambiguities": [<short free-text descriptions of what's unclear>],
  "questions": [
    {
      "id": "<short kebab-case id>",
      "text": "<the question to ask the user>",
      "options": [
        { "label": "<2-6 word label>", "value": "<short value>" },
        ...
      ]
    },
    ...
  ]
}

Rules:
  - "questions" array MUST be empty when confidence is at or above ${CONFIDENCE_THRESHOLD_DEFAULT}.
  - "questions" MUST contain at most ${MAX_QUESTIONS_PER_ROUND} entries. Anything beyond
    that signals the request is too vague to plan from - collapse the
    most important questions into the cap.
  - Each question MUST present 2-4 "options" entries when the question
    type permits (categorical, scoped, scalar). For genuinely free-form
    questions ("describe X"), use options: null.
  - NEVER ask the user to do work the system can do. Bad: "What
    companies are competitors?" Good: "Should I include indie studios
    or only AAA?"
  - Output ONLY the JSON object. No markdown fences, no preamble.

If you cannot produce valid JSON, return {"confidence": 0.0, "ambiguities": ["unparseable request"], "questions": []}.`

// ── Memory pre-check ───────────────────────────────────────────────────────

async function memoryResolves(
  ambiguity: string,
  projectId: string | null | undefined,
  privacy: "required" | "preferred" | undefined,
): Promise<boolean> {
  try {
    const { getRelevantFacts } = await import("../memory/fact-search.js")
    // getRelevantFacts is the existing fact-store query helper; it
    // returns rows with a numeric `confidence` field that doubles as a
    // relevance signal (the underlying SQL ranks via cosine similarity
    // and surfaces it in this column for the cloud-bound case). For
    // mock-friendliness in tests we also accept a `score` field on the
    // row, so either wiring works.
    const facts = await getRelevantFacts(ambiguity, projectId ?? undefined, 3, { privacy })
    return facts.some((f) => {
      const row = f as { score?: number; confidence?: number }
      const relevance = row.score ?? row.confidence ?? 0
      return relevance >= MEMORY_RESOLUTION_THRESHOLD
    })
  } catch {
    // Memory layer down - fall back to "not resolved" so the user gets
    // the question. Better to ask twice than skip on a stale system.
    return false
  }
}

// ── Model output parsing (lenient - clarification model is fast/cheap) ────

interface RawClarification {
  confidence: number
  ambiguities: string[]
  questions: Array<{
    id?: string
    text?: string
    options?: Array<{ label?: string; value?: string }> | null
  }>
}

function parseClarification(raw: string): RawClarification | null {
  // Strip markdown fences a chatty model might emit despite instructions.
  const stripped = raw.trim().replace(/^```(?:json)?\s*\n?/i, "").replace(/\n?```\s*$/, "")
  try {
    const parsed = JSON.parse(stripped) as Partial<RawClarification>
    if (typeof parsed.confidence !== "number") return null
    if (!Array.isArray(parsed.ambiguities)) return null
    if (!Array.isArray(parsed.questions)) return null
    return parsed as RawClarification
  } catch {
    // Last-ditch: extract the first JSON object literal in the response.
    const match = stripped.match(/\{[\s\S]*\}/)
    if (!match) return null
    try {
      const parsed = JSON.parse(match[0]) as Partial<RawClarification>
      if (typeof parsed.confidence !== "number") return null
      if (!Array.isArray(parsed.ambiguities)) return null
      if (!Array.isArray(parsed.questions)) return null
      return parsed as RawClarification
    } catch {
      return null
    }
  }
}

function normalizeQuestions(questions: RawClarification["questions"]): Question[] {
  const cleaned: Question[] = []
  for (const q of questions) {
    if (!q.text || typeof q.text !== "string") continue
    const id = (q.id && q.id.length > 0) ? q.id : `q-${cleaned.length + 1}`
    const opts = Array.isArray(q.options) && q.options.length > 0
      ? q.options
          .filter((o) => o && typeof o.label === "string" && typeof o.value === "string")
          .map((o) => ({ label: o.label as string, value: o.value as string }))
      : null
    cleaned.push({ id, text: q.text, options: opts && opts.length > 0 ? opts : null })
    if (cleaned.length >= MAX_QUESTIONS_PER_ROUND) break
  }
  return cleaned
}

// ── Persistence ────────────────────────────────────────────────────────────

async function persistRound(
  taskId: string,
  roundNumber: number,
  questions: Question[],
  confidenceBefore: number | null,
  confidenceAfter: number,
): Promise<void> {
  await query(
    `INSERT INTO clarification_rounds
       (task_id, round_number, questions, confidence_before, confidence_after)
     VALUES ($1, $2, $3::jsonb, $4, $5)
     ON CONFLICT (task_id, round_number) DO UPDATE SET
       questions = EXCLUDED.questions,
       confidence_before = EXCLUDED.confidence_before,
       confidence_after = EXCLUDED.confidence_after`,
    [
      taskId,
      roundNumber,
      JSON.stringify(questions.map((q) => ({ id: q.id, question: q.text, options: q.options, answer: null }))),
      confidenceBefore,
      confidenceAfter,
    ],
  )
  // Maintain the existing tasks.clarification_rounds counter so callers
  // can see "are we at the cap?" without querying clarification_rounds.
  await query(
    `UPDATE tasks SET clarification_rounds = $1, confidence_score = $2 WHERE id = $3`,
    [roundNumber, confidenceAfter, taskId],
  )
}

// ── Public entry ────────────────────────────────────────────────────────────

/**
 * Run the Clarification Pass for a request. The caller is expected to
 * invoke this iteratively (round 1 → present questions → on user
 * answers, round 2 → ...). The engine itself is stateless beyond the
 * `clarification_rounds` row count it persists.
 *
 * @param request Normalized request envelope.
 * @param prevAnswers Optional answers from the previous round (used as
 *   additional context in the system prompt for round 2). Each answer
 *   carries the question text + the user's value.
 */
export async function runClarificationPass(
  request: NormalizedRequest,
  prevAnswers?: Array<{ question: string; answer: string }>,
): Promise<ClarificationResult> {
  // Look up which round we're on (the count column is updated after each
  // persist call, so its current value tells us how many rounds already
  // ran). Round 1 is when count is 0.
  const taskRow = await query<{ clarification_rounds: number }>(
    "SELECT clarification_rounds FROM tasks WHERE id = $1",
    [request.taskId],
  )
  const priorRounds = taskRow.rows[0]?.clarification_rounds ?? 0
  const roundNumber = priorRounds + 1

  const threshold = await getProjectConfidenceThreshold(request.projectId)

  // 2-round cap: if we've already done 2 and we're being asked for a
  // 3rd, force the best-effort path.
  if (roundNumber > MAX_ROUNDS) {
    return {
      confidence: 0,
      ambiguities: ["clarification cap reached"],
      questions: null,
      shouldProceedToPlan: true,
      bestEffortLowConfidence: true,
      roundNumber: MAX_ROUNDS,
    }
  }

  // 1. Call the Haiku-tier model with the four §A.2 questions.
  const userMessages: Array<{ role: "user" | "assistant"; content: string }> = [
    { role: "user", content: request.prompt },
  ]
  if (prevAnswers && prevAnswers.length > 0) {
    userMessages.push({
      role: "user",
      content:
        "Previous round answers:\n" +
        prevAnswers.map((a) => `Q: ${a.question}\nA: ${a.answer}`).join("\n\n"),
    })
  }

  // Conservative prefill estimate (system prompt + all user turns), shared with
  // the nano guard so gate and guard agree; CJK counts ~1 token/char. A large or
  // token-dense pasted prompt falls through to the normal fast tier.
  const inputTokenEstimate =
    estimateTextTokens(SYSTEM_PROMPT) + userMessages.reduce((sum, m) => sum + estimateTextTokens(m.content), 0)

  let raw: RawClarification | null = null
  try {
    const response = await chatCompletion(
      [{ role: "system", content: SYSTEM_PROMPT }, ...userMessages],
      undefined,
      {
        routingContext: { assistantTier: "fast", context: "clarification", inputTokenEstimate, privacy: request.privacy },
        costContext: "clarification",
        taskId: request.taskId,
        privacy: request.privacy,
        maxTokens: 800,
        temperature: 0.2,
      },
    )
    raw = parseClarification(response.content)
  } catch (err) {
    logEvent("warn", "clarification", `clarification model call failed: ${err instanceof Error ? err.message : String(err)}`, {
      taskId: request.taskId,
    })
  }

  // Defensive default if the model output was unparseable. We don't
  // halt the user - we proceed with low confidence and let the Plan
  // Card surface that.
  if (!raw) {
    const result: ClarificationResult = {
      confidence: 0.5,
      ambiguities: ["clarification model output unparseable"],
      questions: null,
      shouldProceedToPlan: true,
      bestEffortLowConfidence: true,
      roundNumber,
    }
    await persistRound(request.taskId, roundNumber, [], null, result.confidence)
    return result
  }

  // 2. Memory pre-check - drop ambiguities the system can already
  // resolve from facts/core_memory.
  let confidence = Math.max(0, Math.min(1, raw.confidence))
  const remainingAmbiguities: string[] = []
  for (const a of raw.ambiguities) {
    if (typeof a !== "string" || a.length === 0) continue
    const resolved = await memoryResolves(a, request.projectId, request.privacy)
    if (resolved) {
      confidence = Math.min(1, confidence + MEMORY_RESOLUTION_BUMP)
      logEvent("info", "clarification", `memory resolved ambiguity: ${a.slice(0, 60)}`, { taskId: request.taskId })
      continue
    }
    remainingAmbiguities.push(a)
  }

  // 3. Above-threshold path: skip questions entirely.
  if (confidence >= threshold) {
    await persistRound(request.taskId, roundNumber, [], raw.confidence, confidence)
    return {
      confidence,
      ambiguities: remainingAmbiguities,
      questions: null,
      shouldProceedToPlan: true,
      roundNumber,
    }
  }

  // 4. Below-threshold path: emit batched questions (capped at 3).
  const questions = normalizeQuestions(raw.questions)

  // If the model under-delivered (no questions despite low confidence),
  // we still proceed to plan with low confidence rather than loop
  // forever. The Plan Card surfaces the bestEffort flag.
  if (questions.length === 0) {
    await persistRound(request.taskId, roundNumber, [], raw.confidence, confidence)
    return {
      confidence,
      ambiguities: remainingAmbiguities,
      questions: null,
      shouldProceedToPlan: true,
      bestEffortLowConfidence: true,
      roundNumber,
    }
  }

  await persistRound(request.taskId, roundNumber, questions, raw.confidence, confidence)

  // 5. If we just persisted round 2 and confidence is STILL below
  // threshold, the next caller invocation hits the cap branch above
  // and force-proceeds. For round 1, surface the questions normally.
  return {
    confidence,
    ambiguities: remainingAmbiguities,
    questions,
    shouldProceedToPlan: false,
    roundNumber,
  }
}
