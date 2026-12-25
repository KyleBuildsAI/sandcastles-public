/**
 * Harness Reliability Lab route tests (services/api/src/routes/harness.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), llm.js (chatCompletion) and
 * harness-recommendations.js. Uses the REAL validation.js (UUID_REGEX)
 * and the route's pure scoreRun/augmentPrompt helpers so the per-model
 * run + scoring path is exercised end to end.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

// ── Row shapes ───────────────────────────────────────────────────────────────
interface ExperimentRow {
  id: string; name: string; description: string | null; experiment_type: string;
  experiment_kind: string; task_type: string | null; prompt: string;
  system_prompt: string | null; selected_models: string[];
  chaos_options: unknown; rubric: unknown; status: string; created_at: string;
}

interface HarnessRunRow {
  id: string; experiment_id: string; model: string; status: string;
  output: string | null; error_message: string | null; latency_ms: number | null;
  input_tokens: number | null; output_tokens: number | null;
  estimated_cost: number | null; fallback_used: boolean | null;
  scores: string | null; final_score: number | null; verdict: string | null;
  replay_of: string | null; created_at: string; completed_at: string | null;
}

interface TraceRow {
  id: string; run_id: string; step_index: number; step_type: string;
  label: string; model: string | null; tool: string | null; status: string;
  summary: string | null; metadata: string | null;
}

interface RecRow {
  id: string; experiment_id: string | null; task_type: string;
  winning_model: string; fallback_model: string | null; cheap_model: string | null;
  reason: string | null; proposed_rule: string; status: string;
  created_at: string; decided_at: string | null; decided_by: string | null;
}

function makeExperiment(over: Partial<ExperimentRow> = {}): ExperimentRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Router bake-off", description: null, experiment_type: "harness",
    experiment_kind: "model_router", task_type: "simple_chat",
    prompt: "Summarize this.", system_prompt: null,
    selected_models: ["claude-sonnet"], chaos_options: [], rubric: [],
    status: "running", created_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

const db = {
  experiments: [] as ExperimentRow[],
  runs: [] as HarnessRunRow[],
  traces: [] as TraceRow[],
  recs: [] as RecRow[],
  cacheCleared: 0,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── create experiment ──────────────────────────────────────────
      if (s.startsWith("INSERT INTO experiments")) {
        const [name, description, kind, taskType, , prompt, systemPrompt, models, chaos, rubric] =
          params as [string, string | null, string, string, string, string, string | null, string[], string, string]
        const row = makeExperiment({
          id: `exp-${db.experiments.length + 1}`, name, description,
          experiment_kind: kind, task_type: taskType, prompt, system_prompt: systemPrompt,
          selected_models: models,
          chaos_options: JSON.parse(chaos) as unknown, rubric: JSON.parse(rubric) as unknown,
          status: "running",
        })
        db.experiments.push(row)
        return { rows: [{ id: row.id, created_at: row.created_at }] }
      }

      // ── loadRunSpec: SELECT id, experiment_kind, ... FROM experiments WHERE id = $1 AND experiment_type = 'harness' ──
      if (s.startsWith("SELECT id, experiment_kind, task_type, prompt, system_prompt, chaos_options, rubric FROM experiments WHERE id = $1 AND experiment_type = 'harness'")) {
        const [id] = params as [string]
        const e = db.experiments.find((x) => x.id === id && x.experiment_type === "harness")
        if (!e) return { rows: [] }
        return { rows: [{
          id: e.id, experiment_kind: e.experiment_kind, task_type: e.task_type,
          prompt: e.prompt, system_prompt: e.system_prompt,
          chaos_options: e.chaos_options, rubric: e.rubric,
        }] }
      }

      // ── run: re-fetch selected_models ──────────────────────────────
      if (s.startsWith("SELECT selected_models FROM experiments WHERE id = $1")) {
        const [id] = params as [string]
        const e = db.experiments.find((x) => x.id === id)
        return { rows: e ? [{ selected_models: e.selected_models }] : [] }
      }

      // ── runHarnessForModel: INSERT harness_runs ... RETURNING id ────
      if (s.startsWith("INSERT INTO harness_runs")) {
        const [experimentId, model, replayOf] = params as [string, string, string | null]
        const row: HarnessRunRow = {
          id: `run-${db.runs.length + 1}`, experiment_id: experimentId, model,
          status: "running", output: null, error_message: null, latency_ms: null,
          input_tokens: null, output_tokens: null, estimated_cost: null, fallback_used: null,
          scores: null, final_score: null, verdict: null, replay_of: replayOf,
          created_at: "2026-05-02T00:00:00Z", completed_at: null,
        }
        db.runs.push(row)
        return { rows: [{ id: row.id }] }
      }

      // ── runHarnessForModel: UPDATE harness_runs SET status = $1, output ... (success path) ──
      if (s.startsWith("UPDATE harness_runs SET status = $1, output = $2")) {
        const runId = params[params.length - 1] as string
        const r = db.runs.find((x) => x.id === runId)
        if (r) {
          r.status = params[0] as string
          r.output = params[1] as string | null
          r.latency_ms = params[2] as number | null
          r.input_tokens = params[3] as number | null
          r.output_tokens = params[4] as number | null
          r.estimated_cost = params[5] as number | null
          r.fallback_used = params[6] as boolean | null
          r.scores = params[7] as string | null
          r.final_score = params[8] as number | null
          r.verdict = params[9] as string | null
          r.completed_at = "2026-05-02T00:00:01Z"
        }
        return { rows: [] }
      }

      // ── runHarnessForModel: UPDATE harness_runs SET status = 'error' ... (error path) ──
      if (s.startsWith("UPDATE harness_runs SET status = 'error'")) {
        const runId = params[params.length - 1] as string
        const r = db.runs.find((x) => x.id === runId)
        if (r) {
          r.status = "error"
          r.error_message = params[0] as string | null
          r.latency_ms = params[1] as number | null
          r.scores = params[2] as string | null
          r.final_score = params[3] as number | null
          r.verdict = params[4] as string | null
          r.completed_at = "2026-05-02T00:00:01Z"
        }
        return { rows: [] }
      }

      // ── runHarnessForModel: INSERT trace entries ───────────────────
      if (s.startsWith("INSERT INTO harness_trace_entries")) {
        const [runId, stepIndex, stepType, label, model, tool, status, summary, metadata] =
          params as [string, number, string, string, string | null, string | null, string, string | null, string | null]
        db.traces.push({
          id: `trace-${db.traces.length + 1}`, run_id: runId, step_index: stepIndex,
          step_type: stepType, label, model, tool, status, summary, metadata,
        })
        return { rows: [] }
      }

      // ── list experiments (GET /v1/harness/experiments) ─────────────
      if (s.startsWith("SELECT e.id, e.name, e.description, e.experiment_kind")) {
        const rows = db.experiments
          .filter((e) => e.experiment_type === "harness")
          .map((e) => {
            const runsFor = db.runs.filter((r) => r.experiment_id === e.id)
            const best = [...runsFor].sort((a, b) => (b.final_score ?? -1) - (a.final_score ?? -1))[0]
            return {
              id: e.id, name: e.name, description: e.description,
              experiment_kind: e.experiment_kind, task_type: e.task_type, prompt: e.prompt,
              selected_models: e.selected_models, status: e.status, created_at: e.created_at,
              run_count: String(runsFor.length),
              best_model: best ? best.model : null,
              best_score: best ? best.final_score : null,
            }
          })
        return { rows }
      }

      // ── detail experiment (GET /v1/harness/experiments/:id) ────────
      if (s.startsWith("SELECT id, name, description, experiment_kind, task_type, prompt, system_prompt, selected_models, chaos_options, rubric, status, created_at FROM experiments WHERE id = $1 AND experiment_type = 'harness'")) {
        const [id] = params as [string]
        const e = db.experiments.find((x) => x.id === id && x.experiment_type === "harness")
        return { rows: e ? [e] : [] }
      }

      // ── detail runs (GET /v1/harness/experiments/:id runs) ─────────
      if (s.startsWith("SELECT id, model, route, status, output, error_message")) {
        const [experimentId] = params as [string]
        return { rows: db.runs.filter((r) => r.experiment_id === experimentId) }
      }

      // ── trace (GET /v1/harness/runs/:id/trace) ─────────────────────
      if (s.startsWith("SELECT id, step_index, step_type, label, model, route, tool, status, summary, metadata, occurred_at FROM harness_trace_entries WHERE run_id = $1")) {
        const [runId] = params as [string]
        return { rows: db.traces.filter((t) => t.run_id === runId).sort((a, b) => a.step_index - b.step_index) }
      }

      // ── replay: SELECT experiment_id, model FROM harness_runs WHERE id = $1 ──
      if (s.startsWith("SELECT experiment_id, model FROM harness_runs WHERE id = $1")) {
        const [id] = params as [string]
        const r = db.runs.find((x) => x.id === id)
        return { rows: r ? [{ experiment_id: r.experiment_id, model: r.model }] : [] }
      }

      // ── export: SELECT * FROM experiments WHERE id = $1 AND experiment_type = 'harness' ──
      if (s.startsWith("SELECT * FROM experiments WHERE id = $1 AND experiment_type = 'harness'")) {
        const [id] = params as [string]
        const e = db.experiments.find((x) => x.id === id && x.experiment_type === "harness")
        return { rows: e ? [e] : [] }
      }

      // ── export: SELECT * FROM harness_runs WHERE experiment_id = $1 ──
      if (s.startsWith("SELECT * FROM harness_runs WHERE experiment_id = $1")) {
        const [experimentId] = params as [string]
        return { rows: db.runs.filter((r) => r.experiment_id === experimentId) }
      }

      // ── export: trace join ─────────────────────────────────────────
      if (s.startsWith("SELECT t.* FROM harness_trace_entries t")) {
        const [experimentId] = params as [string]
        const runIds = db.runs.filter((r) => r.experiment_id === experimentId).map((r) => r.id)
        return { rows: db.traces.filter((t) => runIds.includes(t.run_id)) }
      }

      // ── create router recommendation ───────────────────────────────
      if (s.startsWith("INSERT INTO router_recommendations")) {
        const [experimentId, taskType, winningModel, fallbackModel, cheapModel, reason, proposed] =
          params as [string | null, string, string, string | null, string | null, string | null, string]
        const row: RecRow = {
          id: `rec-${db.recs.length + 1}`, experiment_id: experimentId, task_type: taskType,
          winning_model: winningModel, fallback_model: fallbackModel, cheap_model: cheapModel,
          reason, proposed_rule: proposed, status: "staged",
          created_at: "2026-05-03T00:00:00Z", decided_at: null, decided_by: null,
        }
        db.recs.push(row)
        return { rows: [{ id: row.id, created_at: row.created_at }] }
      }

      // ── list recommendations with status filter ────────────────────
      if (s.startsWith("SELECT * FROM router_recommendations WHERE status = $1")) {
        const [status] = params as [string]
        return { rows: db.recs.filter((r) => r.status === status) }
      }
      // ── list all recommendations ───────────────────────────────────
      if (s.startsWith("SELECT * FROM router_recommendations ORDER BY")) {
        return { rows: [...db.recs] }
      }

      // ── decide recommendation ──────────────────────────────────────
      if (s.startsWith("UPDATE router_recommendations SET status = $1, decided_at = NOW(), decided_by = $2")) {
        const [decision, decidedBy, id] = params as [string, string, string]
        const r = db.recs.find((x) => x.id === id && x.status === "staged")
        if (!r) return { rows: [], rowCount: 0 }
        r.status = decision
        r.decided_by = decidedBy
        r.decided_at = "2026-05-04T00:00:00Z"
        return { rows: [], rowCount: 1 }
      }

      return { rows: [] }
    },
  },
})

// llm.js - chatCompletion is invoked once per selected model inside runHarnessForModel.
mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (
      _messages: Array<{ role: string; content: string }>,
      model: string,
    ) => {
      if (model === "explode-model") throw new Error("model blew up")
      if (model === "empty-model") {
        return {
          content: "", model, input_tokens: 5, output_tokens: 0, cost_usd: 0,
          routing_reason: "direct", fallback_used: false, tool_call_count: 0,
        }
      }
      return {
        content: "A concise summary of the document.",
        model, input_tokens: 100, output_tokens: 20, cost_usd: 0.0004,
        routing_reason: "direct", fallback_used: false, tool_call_count: 0,
      }
    },
  },
})

// harness-recommendations.js - clearHarnessRecommendationCache + isHarnessRouterEnabled
// (decide) and getAcceptedRecommendationsSummary (router-config).
mock.module("../lib/harness-recommendations.js", {
  namedExports: {
    clearHarnessRecommendationCache: () => { db.cacheCleared += 1 },
    isHarnessRouterEnabled: () => true,
    getAcceptedRecommendationsSummary: async () => ({
      enabled: true, accepted_count: 2, task_types: ["simple_chat", "code_help"],
    }),
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const harness = (await import(`../routes/harness.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(harness)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.experiments = []; db.runs = []; db.traces = []; db.recs = []
  db.cacheCleared = 0; db.throwNext = false
}

const ID = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const BAD = "not-a-uuid"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

const validCreate = {
  name: "Router bake-off", experiment_kind: "model_router",
  prompt: "Summarize this document.", selected_models: ["claude-sonnet"],
}

// ── POST /v1/harness/experiments ─────────────────────────────────────────────
test("POST /v1/harness/experiments - success → 201", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/experiments`, j({
      ...validCreate, description: "d", task_type: "code_help",
      system_prompt: "be brief", chaos_options: ["model_timeout", "bogus"],
      rubric: [{ key: "accuracy", label: "Accuracy", weight: 100 }],
      selected_models: ["a", "b", "a"],
    }))
    assert.equal(res.status, 201)
    const body = await res.json() as { id: string; status: string }
    assert.equal(body.status, "running")
    assert.equal(db.experiments.length, 1)
    // duplicate selected_models deduped to 2
    assert.equal(db.experiments[0].selected_models.length, 2)
    // task_type honored
    assert.equal(db.experiments[0].task_type, "code_help")
    // unknown chaos option filtered out
    assert.deepEqual(db.experiments[0].chaos_options, ["model_timeout"])
  } finally { await close() }
})

test("POST /v1/harness/experiments - missing required fields → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/experiments`, j({ name: "x", prompt: "p" }))).status, 400)
  } finally { await close() }
})

test("POST /v1/harness/experiments - name too long → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/experiments`, j({ ...validCreate, name: "x".repeat(201) }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/harness/experiments - prompt too long → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/experiments`, j({ ...validCreate, prompt: "x".repeat(20_001) }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/harness/experiments - system_prompt too long → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/experiments`, j({ ...validCreate, system_prompt: "x".repeat(10_001) }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/harness/experiments - invalid experiment_kind → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/experiments`, j({ ...validCreate, experiment_kind: "nonsense" }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/harness/experiments - empty selected_models → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/experiments`, j({ ...validCreate, selected_models: [] }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/harness/experiments - too many selected_models → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/experiments`, j({ ...validCreate, selected_models: ["a", "b", "c", "d", "e"] }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/harness/experiments - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/experiments`, j(validCreate))).status, 500)
  } finally { await close() }
})

// ── POST /v1/harness/experiments/:id/run ─────────────────────────────────────
test("POST /v1/harness/experiments/:id/run - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/experiments/${BAD}/run`, { method: "POST" })).status, 400)
  } finally { await close() }
})

test("POST /v1/harness/experiments/:id/run - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/experiments/${ID}/run`, { method: "POST" })).status, 404)
  } finally { await close() }
})

test("POST /v1/harness/experiments/:id/run - runs each model, persists runs + traces → 200", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID, experiment_kind: "model_router", selected_models: ["m-one", "m-two"], rubric: [] }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/experiments/${ID}/run`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { run_ids: string[] }
    assert.equal(body.run_ids.length, 2)
    assert.equal(db.runs.length, 2)
    // success path was taken (chatCompletion returned content)
    assert.equal(db.runs[0].status, "success")
    assert.ok(db.runs[0].final_score !== null)
    assert.ok((db.runs[0].verdict ?? "").length > 0)
    // trace entries persisted for each run
    assert.ok(db.traces.filter((t) => t.run_id === db.runs[0].id).length > 0)
  } finally { await close() }
})

test("POST /v1/harness/experiments/:id/run - chaos + injection kinds exercise augmentPrompt", async () => {
  reset()
  db.experiments.push(makeExperiment({
    id: ID, experiment_kind: "chaos", selected_models: ["m-one"],
    chaos_options: ["model_timeout"], task_type: "tool_use",
  }))
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/experiments/${ID}/run`, { method: "POST" })).status, 200)
    assert.equal(db.runs[0].status, "success")
  } finally { await close() }
})

test("POST /v1/harness/experiments/:id/run - empty model output downgrades to partial", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID, experiment_kind: "freeform", selected_models: ["empty-model"] }))
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/experiments/${ID}/run`, { method: "POST" })).status, 200)
    assert.equal(db.runs[0].status, "partial")
    assert.equal(db.runs[0].verdict, "partial")
  } finally { await close() }
})

test("POST /v1/harness/experiments/:id/run - model throws → run recorded as error (still 200)", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID, experiment_kind: "prompt_injection", selected_models: ["explode-model"] }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/experiments/${ID}/run`, { method: "POST" })
    assert.equal(res.status, 200)
    assert.equal(db.runs[0].status, "error")
    assert.ok((db.runs[0].error_message ?? "").includes("model blew up"))
  } finally { await close() }
})

test("POST /v1/harness/experiments/:id/run - db error → 500", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/experiments/${ID}/run`, { method: "POST" })).status, 500)
  } finally { await close() }
})

// ── GET /v1/harness/experiments ──────────────────────────────────────────────
test("GET /v1/harness/experiments - lists with run_count + best", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID }))
  db.runs.push({
    id: "run-1", experiment_id: ID, model: "claude-sonnet", status: "success",
    output: "ok", error_message: null, latency_ms: 10, input_tokens: 1, output_tokens: 1,
    estimated_cost: 0, fallback_used: false, scores: "[]", final_score: 88, verdict: "pass",
    replay_of: null, created_at: "2026-05-02T00:00:00Z", completed_at: "2026-05-02T00:00:01Z",
  })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/experiments`)
    assert.equal(res.status, 200)
    const body = await res.json() as { experiments: Array<{ id: string; run_count: number; best_model: string | null; best_score: number | null }> }
    assert.equal(body.experiments.length, 1)
    assert.equal(body.experiments[0].run_count, 1)
    assert.equal(body.experiments[0].best_model, "claude-sonnet")
    assert.equal(body.experiments[0].best_score, 88)
  } finally { await close() }
})

test("GET /v1/harness/experiments - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/experiments`)).status, 500)
  } finally { await close() }
})

// ── GET /v1/harness/experiments/:id ──────────────────────────────────────────
test("GET /v1/harness/experiments/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/experiments/${BAD}`)).status, 400)
  } finally { await close() }
})

test("GET /v1/harness/experiments/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/experiments/${ID}`)).status, 404)
  } finally { await close() }
})

test("GET /v1/harness/experiments/:id - detail with runs → 200", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID }))
  db.runs.push({
    id: "run-1", experiment_id: ID, model: "claude-sonnet", status: "success",
    output: "ok", error_message: null, latency_ms: 10, input_tokens: 1, output_tokens: 1,
    estimated_cost: 0, fallback_used: false, scores: "[]", final_score: 88, verdict: "pass",
    replay_of: null, created_at: "2026-05-02T00:00:00Z", completed_at: "2026-05-02T00:00:01Z",
  })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/experiments/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { experiment: { id: string }; runs: unknown[] }
    assert.equal(body.experiment.id, ID)
    assert.equal(body.runs.length, 1)
  } finally { await close() }
})

test("GET /v1/harness/experiments/:id - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/experiments/${ID}`)).status, 500)
  } finally { await close() }
})

// ── GET /v1/harness/runs/:id/trace ───────────────────────────────────────────
test("GET /v1/harness/runs/:id/trace - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/runs/${BAD}/trace`)).status, 400)
  } finally { await close() }
})

test("GET /v1/harness/runs/:id/trace - ordered trace entries → 200", async () => {
  reset()
  db.traces.push(
    { id: "t-2", run_id: ID, step_index: 1, step_type: "router", label: "Router", model: "m", tool: null, status: "success", summary: null, metadata: null },
    { id: "t-1", run_id: ID, step_index: 0, step_type: "task_received", label: "Task", model: null, tool: null, status: "success", summary: null, metadata: null },
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/runs/${ID}/trace`)
    assert.equal(res.status, 200)
    const body = await res.json() as { trace: Array<{ step_index: number }> }
    assert.equal(body.trace.length, 2)
    assert.equal(body.trace[0].step_index, 0)
  } finally { await close() }
})

test("GET /v1/harness/runs/:id/trace - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/runs/${ID}/trace`)).status, 500)
  } finally { await close() }
})

// ── POST /v1/harness/runs/:id/replay ─────────────────────────────────────────
test("POST /v1/harness/runs/:id/replay - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/runs/${BAD}/replay`, { method: "POST" })).status, 400)
  } finally { await close() }
})

test("POST /v1/harness/runs/:id/replay - run not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/runs/${ID}/replay`, { method: "POST" })).status, 404)
  } finally { await close() }
})

test("POST /v1/harness/runs/:id/replay - experiment gone → 404", async () => {
  reset()
  db.runs.push({
    id: ID, experiment_id: "missing-exp", model: "claude-sonnet", status: "success",
    output: "ok", error_message: null, latency_ms: 10, input_tokens: 1, output_tokens: 1,
    estimated_cost: 0, fallback_used: false, scores: "[]", final_score: 88, verdict: "pass",
    replay_of: null, created_at: "2026-05-02T00:00:00Z", completed_at: "2026-05-02T00:00:01Z",
  })
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/runs/${ID}/replay`, { method: "POST" })).status, 404)
  } finally { await close() }
})

test("POST /v1/harness/runs/:id/replay - re-runs + links replay_of → 200", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID2, experiment_kind: "freeform", selected_models: ["claude-sonnet"] }))
  db.runs.push({
    id: ID, experiment_id: ID2, model: "claude-sonnet", status: "success",
    output: "ok", error_message: null, latency_ms: 10, input_tokens: 1, output_tokens: 1,
    estimated_cost: 0, fallback_used: false, scores: "[]", final_score: 88, verdict: "pass",
    replay_of: null, created_at: "2026-05-02T00:00:00Z", completed_at: "2026-05-02T00:00:01Z",
  })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/runs/${ID}/replay`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { replay_run_id: string }
    assert.ok(body.replay_run_id)
    const newRun = db.runs.find((r) => r.id === body.replay_run_id)
    assert.ok(newRun)
    assert.equal(newRun?.replay_of, ID)
  } finally { await close() }
})

test("POST /v1/harness/runs/:id/replay - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/runs/${ID}/replay`, { method: "POST" })).status, 500)
  } finally { await close() }
})

// ── GET /v1/harness/experiments/:id/export ───────────────────────────────────
test("GET /v1/harness/experiments/:id/export - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/experiments/${BAD}/export`)).status, 400)
  } finally { await close() }
})

test("GET /v1/harness/experiments/:id/export - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/experiments/${ID}/export`)).status, 404)
  } finally { await close() }
})

test("GET /v1/harness/experiments/:id/export - full dump + attachment header → 200", async () => {
  reset()
  db.experiments.push(makeExperiment({ id: ID }))
  db.runs.push({
    id: "run-1", experiment_id: ID, model: "claude-sonnet", status: "success",
    output: "ok", error_message: null, latency_ms: 10, input_tokens: 1, output_tokens: 1,
    estimated_cost: 0, fallback_used: false, scores: "[]", final_score: 88, verdict: "pass",
    replay_of: null, created_at: "2026-05-02T00:00:00Z", completed_at: "2026-05-02T00:00:01Z",
  })
  db.traces.push({ id: "t-1", run_id: "run-1", step_index: 0, step_type: "task_received", label: "Task", model: null, tool: null, status: "success", summary: null, metadata: null })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/experiments/${ID}/export`)
    assert.equal(res.status, 200)
    assert.ok(res.headers.get("content-disposition")?.includes(`harness-${ID}.json`))
    const body = await res.json() as { experiment: { id: string }; runs: unknown[]; traces: unknown[] }
    assert.equal(body.experiment.id, ID)
    assert.equal(body.runs.length, 1)
    assert.equal(body.traces.length, 1)
  } finally { await close() }
})

test("GET /v1/harness/experiments/:id/export - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/experiments/${ID}/export`)).status, 500)
  } finally { await close() }
})

// ── POST /v1/harness/router-recommendations ──────────────────────────────────
test("POST /v1/harness/router-recommendations - missing fields → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/router-recommendations`, j({ task_type: "simple_chat" }))).status, 400)
  } finally { await close() }
})

test("POST /v1/harness/router-recommendations - invalid experiment_id → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/router-recommendations`, j({
      task_type: "simple_chat", winning_model: "claude-sonnet", experiment_id: BAD,
    }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/harness/router-recommendations - stages a rule → 201", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/router-recommendations`, j({
      task_type: "simple_chat", winning_model: "claude-sonnet",
      fallback_model: "claude-haiku", cheap_model: "local", reason: "fastest",
      experiment_id: ID,
    }))
    assert.equal(res.status, 201)
    const body = await res.json() as { id: string; status: string; proposed_rule: { action: { primary: string } } }
    assert.equal(body.status, "staged")
    assert.equal(body.proposed_rule.action.primary, "claude-sonnet")
    assert.equal(db.recs.length, 1)
    assert.equal(db.recs[0].fallback_model, "claude-haiku")
  } finally { await close() }
})

test("POST /v1/harness/router-recommendations - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/router-recommendations`, j({
      task_type: "simple_chat", winning_model: "claude-sonnet",
    }))
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── GET /v1/harness/router-recommendations ───────────────────────────────────
test("GET /v1/harness/router-recommendations - lists all + status filter", async () => {
  reset()
  db.recs.push(
    { id: "rec-1", experiment_id: ID, task_type: "simple_chat", winning_model: "a", fallback_model: null, cheap_model: null, reason: null, proposed_rule: "{}", status: "staged", created_at: "2026-05-03T00:00:00Z", decided_at: null, decided_by: null },
    { id: "rec-2", experiment_id: ID, task_type: "code_help", winning_model: "b", fallback_model: null, cheap_model: null, reason: null, proposed_rule: "{}", status: "accepted", created_at: "2026-05-03T00:00:00Z", decided_at: "2026-05-04T00:00:00Z", decided_by: "dashboard" },
  )
  const { baseUrl, close } = await startApp()
  try {
    const all = await (await fetch(`${baseUrl}/v1/harness/router-recommendations`)).json() as { recommendations: unknown[] }
    assert.equal(all.recommendations.length, 2)
    const staged = await (await fetch(`${baseUrl}/v1/harness/router-recommendations?status=staged`)).json() as { recommendations: Array<{ id: string }> }
    assert.equal(staged.recommendations.length, 1)
    assert.equal(staged.recommendations[0].id, "rec-1")
  } finally { await close() }
})

test("GET /v1/harness/router-recommendations - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/router-recommendations`)).status, 500)
  } finally { await close() }
})

// ── POST /v1/harness/router-recommendations/:id/decide ───────────────────────
test("POST /v1/harness/router-recommendations/:id/decide - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/router-recommendations/${BAD}/decide`, j({ decision: "accepted" }))).status, 400)
  } finally { await close() }
})

test("POST /v1/harness/router-recommendations/:id/decide - bad decision → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/router-recommendations/${ID}/decide`, j({ decision: "maybe" }))).status, 400)
  } finally { await close() }
})

test("POST /v1/harness/router-recommendations/:id/decide - not found / already decided → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/router-recommendations/${ID}/decide`, j({ decision: "accepted" }))).status, 400)
  } finally { await close() }
})

test("POST /v1/harness/router-recommendations/:id/decide - accepts + busts cache → 200", async () => {
  reset()
  db.recs.push({ id: ID, experiment_id: null, task_type: "simple_chat", winning_model: "a", fallback_model: null, cheap_model: null, reason: null, proposed_rule: "{}", status: "staged", created_at: "2026-05-03T00:00:00Z", decided_at: null, decided_by: null })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/router-recommendations/${ID}/decide`, j({ decision: "accepted" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string; live_routing_enabled: boolean }
    assert.equal(body.status, "accepted")
    assert.equal(body.live_routing_enabled, true)
    assert.equal(db.recs[0].status, "accepted")
    assert.equal(db.recs[0].decided_by, "dashboard")
    assert.equal(db.cacheCleared, 1)
  } finally { await close() }
})

test("POST /v1/harness/router-recommendations/:id/decide - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/harness/router-recommendations/${ID}/decide`, j({ decision: "rejected" }))).status, 500)
  } finally { await close() }
})

// ── GET /v1/harness/router-config ────────────────────────────────────────────
test("GET /v1/harness/router-config - returns accepted summary → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/harness/router-config`)
    assert.equal(res.status, 200)
    const body = await res.json() as { enabled: boolean; accepted_count: number; task_types: string[] }
    assert.equal(body.enabled, true)
    assert.equal(body.accepted_count, 2)
    assert.deepEqual(body.task_types, ["simple_chat", "code_help"])
  } finally { await close() }
})
