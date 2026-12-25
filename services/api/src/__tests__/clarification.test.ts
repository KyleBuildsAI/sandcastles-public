/**
 * Clarification Engine unit tests (Chapter 30 / Step 3).
 *
 * Covers the six scenarios the Builder Prompt requires:
 *   (a) high-confidence path skips questions
 *   (b) low-confidence path returns batched questions with options
 *   (c) memory hit eliminates an ambiguity (and bumps confidence)
 *   (d) two-round cap is enforced
 *   (e) max 3 questions enforced
 *   (f) malformed model output is handled gracefully
 *
 * Mocks the db, llm, fact-search, and logger layers so each test runs
 * deterministically against an in-memory model output and an in-memory
 * fact set. No Postgres, no LiteLLM, no real cache. Every test gets a
 * fresh module import via t=<ms>-<rand> to bust cache.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"

interface MockTaskRow { clarification_rounds: number }

const dbState = {
  taskRow: { clarification_rounds: 0 } as MockTaskRow,
  inserted: [] as Array<{ task_id: string; round_number: number; questions: unknown; confidence_after: number }>,
  taskUpdates: [] as Array<{ rounds: number; confidence: number; taskId: string }>,
  projectConfigRow: null as { value: string } | null,
}

let lastModelContent = ""

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.startsWith("SELECT clarification_rounds")) {
        return { rows: [dbState.taskRow] }
      }
      if (sql.includes("FROM core_memory") && sql.includes("project_config")) {
        return { rows: dbState.projectConfigRow ? [dbState.projectConfigRow] : [] }
      }
      if (sql.startsWith("INSERT INTO clarification_rounds")) {
        const [task_id, round_number, questions, , confidence_after] = (params ?? []) as [string, number, string, unknown, number]
        dbState.inserted.push({
          task_id, round_number,
          questions: JSON.parse(questions),
          confidence_after,
        })
        return { rows: [] }
      }
      if (sql.startsWith("UPDATE tasks SET clarification_rounds")) {
        const [rounds, confidence, taskId] = (params ?? []) as [number, number, string]
        dbState.taskUpdates.push({ rounds, confidence, taskId })
        return { rows: [] }
      }
      return { rows: [] }
    },
    pool: { end: async () => {} },
  },
})

mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async () => ({
      content: lastModelContent,
      model: "claude-haiku-mocked",
      input_tokens: 100,
      output_tokens: 50,
      cost_usd: 0.0001,
      routing_reason: "test",
      fallback_used: false,
    }),
  },
})

const factSearchState = {
  facts: [] as Array<{ id: string; score: number }>,
}

mock.module("../lib/memory/fact-search.js", {
  namedExports: {
    getRelevantFacts: async () => factSearchState.facts,
  },
})

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
})

async function freshClarification(): Promise<typeof import("../lib/orchestrator/clarification.js")> {
  return import(`../lib/orchestrator/clarification.js?t=${Date.now()}-${Math.random()}`)
}

function resetDb(): void {
  dbState.taskRow = { clarification_rounds: 0 }
  dbState.inserted.length = 0
  dbState.taskUpdates.length = 0
  dbState.projectConfigRow = null
  factSearchState.facts.length = 0
}

// ── (a) High-confidence path skips questions ────────────────────────────────
test("(a) high-confidence path skips questions and proceeds to plan", async () => {
  resetDb()
  lastModelContent = JSON.stringify({
    confidence: 0.92,
    ambiguities: [],
    questions: [],
  })
  const { runClarificationPass } = await freshClarification()
  const r = await runClarificationPass({
    prompt: "Summarize today's calendar in 3 bullet points",
    taskId: "task-aaa",
  })
  assert.equal(r.shouldProceedToPlan, true)
  assert.equal(r.questions, null)
  assert.ok(r.confidence >= 0.75)
  // Persisted with empty questions array
  assert.equal(dbState.inserted.length, 1)
  assert.deepEqual(dbState.inserted[0].questions, [])
})

// ── (b) Low-confidence path returns batched questions with options ─────────
test("(b) low-confidence returns up-to-3 batched questions with options preserved", async () => {
  resetDb()
  lastModelContent = JSON.stringify({
    confidence: 0.4,
    ambiguities: ["scope unclear", "sources unspecified"],
    questions: [
      { id: "scope", text: "Depth or breadth?", options: [{ label: "Top 3 deep", value: "deep" }, { label: "Top 10 summary", value: "shallow" }] },
      { id: "sources", text: "Which sources?", options: [{ label: "Arxiv only", value: "arxiv" }, { label: "Web at large", value: "web" }, { label: "Mix", value: "mix" }] },
    ],
  })
  const { runClarificationPass } = await freshClarification()
  const r = await runClarificationPass({
    prompt: "Research competitors",
    taskId: "task-bbb",
  })
  assert.equal(r.shouldProceedToPlan, false)
  assert.ok(r.questions !== null)
  assert.equal(r.questions!.length, 2)
  assert.ok(r.questions![0].options !== null)
  assert.equal(r.questions![0].options!.length, 2)
})

// ── (c) Memory hit eliminates an ambiguity ──────────────────────────────────
test("(c) memory pre-check drops resolvable ambiguities AND bumps confidence", async () => {
  resetDb()
  factSearchState.facts.push({ id: "fact-1", score: 0.91 }) // Above 0.78 floor
  lastModelContent = JSON.stringify({
    confidence: 0.7,           // 0.05 below 0.75 threshold
    ambiguities: ["which sources to use"],
    questions: [
      { id: "sources", text: "Arxiv or web?", options: [{ label: "Arxiv", value: "a" }, { label: "Web", value: "w" }] },
    ],
  })
  const { runClarificationPass } = await freshClarification()
  const r = await runClarificationPass({
    prompt: "Research neural network optimization",
    taskId: "task-ccc",
  })
  // Memory bump (0.06) takes 0.7 → 0.76 ≥ 0.75 threshold, so we proceed.
  assert.equal(r.shouldProceedToPlan, true)
  assert.equal(r.ambiguities.length, 0, "ambiguity should be filtered by memory hit")
  assert.equal(r.questions, null, "no questions emitted when threshold met after bump")
})

// ── (d) Two-round cap ──────────────────────────────────────────────────────
test("(d) two-round cap forces best-effort plan on the third invocation", async () => {
  resetDb()
  dbState.taskRow = { clarification_rounds: 2 }   // already at cap
  // Model content irrelevant - cap branch short-circuits the call.
  lastModelContent = "{}"
  const { runClarificationPass } = await freshClarification()
  const r = await runClarificationPass({
    prompt: "Vague request",
    taskId: "task-ddd",
  })
  assert.equal(r.shouldProceedToPlan, true)
  assert.equal(r.bestEffortLowConfidence, true)
  assert.equal(r.questions, null)
  assert.equal(r.roundNumber, 2)
  assert.equal(dbState.inserted.length, 0, "cap branch must not persist a fresh round")
})

// ── (e) Max 3 questions enforced ───────────────────────────────────────────
test("(e) more than 3 questions from the model are truncated to 3", async () => {
  resetDb()
  lastModelContent = JSON.stringify({
    confidence: 0.3,
    ambiguities: ["a", "b", "c", "d", "e"],
    questions: [
      { id: "q1", text: "?1", options: [{ label: "x", value: "x" }, { label: "y", value: "y" }] },
      { id: "q2", text: "?2", options: [{ label: "x", value: "x" }, { label: "y", value: "y" }] },
      { id: "q3", text: "?3", options: [{ label: "x", value: "x" }, { label: "y", value: "y" }] },
      { id: "q4", text: "?4", options: [{ label: "x", value: "x" }, { label: "y", value: "y" }] },
      { id: "q5", text: "?5", options: [{ label: "x", value: "x" }, { label: "y", value: "y" }] },
    ],
  })
  const { runClarificationPass } = await freshClarification()
  const r = await runClarificationPass({
    prompt: "Vague long",
    taskId: "task-eee",
  })
  assert.ok(r.questions !== null)
  assert.equal(r.questions!.length, 3, "max 3 questions per round hard cap")
})

// ── (f) Malformed model output handled gracefully ──────────────────────────
test("(f) unparseable model output proceeds best-effort with low-confidence flag", async () => {
  resetDb()
  lastModelContent = "not even close to JSON {{{"
  const { runClarificationPass } = await freshClarification()
  const r = await runClarificationPass({
    prompt: "Test malformed",
    taskId: "task-fff",
  })
  assert.equal(r.shouldProceedToPlan, true)
  assert.equal(r.bestEffortLowConfidence, true)
  assert.equal(r.questions, null)
  // Round STILL persisted (with empty questions) so the cap counter
  // increments - otherwise an unparseable model would loop forever.
  assert.equal(dbState.inserted.length, 1)
})

// ── Bonus: project-level threshold override is honored ─────────────────────
test("(g) project-level confidence threshold override is honored", async () => {
  resetDb()
  dbState.projectConfigRow = { value: "0.50" } // looser threshold
  lastModelContent = JSON.stringify({
    confidence: 0.55,
    ambiguities: [],
    questions: [],
  })
  const { runClarificationPass } = await freshClarification()
  const r = await runClarificationPass({
    prompt: "Project-scoped vague request",
    taskId: "task-ggg",
    projectId: "proj-1",
  })
  // 0.55 < global 0.75 but ≥ project override 0.50, so we proceed.
  assert.equal(r.shouldProceedToPlan, true)
  assert.equal(r.questions, null)
})

// ── Bonus: markdown-fenced JSON is still accepted ──────────────────────────
test("(h) markdown-fenced JSON output is parsed leniently", async () => {
  resetDb()
  lastModelContent = "```json\n" + JSON.stringify({
    confidence: 0.9,
    ambiguities: [],
    questions: [],
  }) + "\n```"
  const { runClarificationPass } = await freshClarification()
  const r = await runClarificationPass({
    prompt: "Wrapped output",
    taskId: "task-hhh",
  })
  assert.equal(r.shouldProceedToPlan, true)
  assert.ok(r.confidence >= 0.75)
})
