/**
 * Agents route tests (services/api/src/routes/agents.ts).
 *
 * Harness mirrors wallets-routes.test.ts / schedules-routes.test.ts:
 * mount the Router on a bare Express app, hit it with native fetch on a
 * random port. Mocks db.js (in-memory SQL-matching fake), queue.js
 * (taskQueue stub so no real Redis/BullMQ connection), model-validation.js
 * (statically imported by the route), and the dynamically-imported
 * llm.js, agents/clarification.js and agents/session-auto-allow.js.
 *
 * Uses the REAL validation.js (UUID_REGEX) so the id-vs-slug branch and
 * the UUID 400 guards are exercised live.
 *
 * Notes on error semantics: every handler in agents.ts wraps its DB
 * work in try/catch and maps a thrown error to 500, EXCEPT the SSE
 * endpoint (/events) which swallows DB errors and keeps streaming. So
 * we only assert 500 on the JSON handlers, and drive /events far enough
 * to cover its setup + the initial-state write without depending on the
 * 2s poll interval.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface AgentRow {
  id: string; name: string; slug: string; description: string | null;
  system_prompt: string; goal_template: string | null; assistant_id: string;
  model: string | null; max_iterations: number; max_cost_usd: string;
  timeout_minutes: number; tools: string[]; config: unknown;
  is_template: boolean; enabled: boolean;
  created_at: string; updated_at: string;
}

function makeAgent(over: Partial<AgentRow> = {}): AgentRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Researcher", slug: "researcher", description: null,
    system_prompt: "You research things.", goal_template: null,
    assistant_id: "general", model: "claude-sonnet",
    max_iterations: 50, max_cost_usd: "5.00", timeout_minutes: 120,
    tools: ["web_search"], config: {}, is_template: false, enabled: true,
    created_at: "2026-05-01T00:00:00Z", updated_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

interface RunRow {
  id: string; agent_id: string; goal: string; status: string;
  context: Record<string, unknown> | null; current_step: number;
  cost_usd: string; max_iterations: number | null; max_cost_usd: string | null;
  max_duration_seconds: number | null; total_paused_seconds: number;
  started_at: string | null; paused_at: string | null; completed_at: string | null;
  task_id: string | null; plan: unknown; result: unknown; error: unknown;
  created_at: string;
}

function makeRun(over: Partial<RunRow> = {}): RunRow {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    agent_id: "11111111-1111-4111-8111-111111111111",
    goal: "do it", status: "running", context: {}, current_step: 0,
    cost_usd: "0.50", max_iterations: null, max_cost_usd: null,
    max_duration_seconds: 3600, total_paused_seconds: 0,
    started_at: "2026-05-01T00:00:00Z", paused_at: null, completed_at: null,
    task_id: null, plan: null, result: null, error: null,
    created_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

interface StepRow {
  id: string; run_id: string; step_number: number; phase: string;
  observation: string | null; status: string; cost_usd: string;
  model?: string | null; fallback_used?: boolean;
}

const db = {
  agents: [] as AgentRow[],
  runs: [] as RunRow[],
  steps: [] as StepRow[],
  enqueued: [] as Array<{ name: string; data: unknown }>,
  throwNext: false,
  // model-validation outcome toggle
  modelValidationOk: true,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── GET /v1/agents - list w/ run_count + last_run_status join ───
      if (s.startsWith("SELECT a.*,") && s.includes("FROM agents a")) {
        let rows = db.agents.filter((a) => a.enabled || s.indexOf("WHERE") === -1 ? true : true)
        // Reproduce the WHERE filters the route assembles.
        if (s.includes("WHERE enabled = true")) rows = db.agents.filter((a) => a.enabled)
        else rows = [...db.agents]
        if (s.includes("is_template = true")) rows = rows.filter((a) => a.is_template)
        if (s.includes("is_template = false")) rows = rows.filter((a) => !a.is_template)
        return {
          rows: rows.map((a) => ({
            ...a,
            run_count: String(db.runs.filter((r) => r.agent_id === a.id).length),
            last_run_status: db.runs.filter((r) => r.agent_id === a.id).slice(-1)[0]?.status ?? null,
          })),
        }
      }

      // ── agent suggestions: handled in-handler, no SQL ──────────────

      // ── single agent by id or slug ─────────────────────────────────
      if (s.startsWith("SELECT * FROM agents WHERE id = $1 AND enabled = true")
          || s.startsWith("SELECT * FROM agents WHERE slug = $1 AND enabled = true")) {
        const [v] = params as [string]
        const isId = s.includes("id = $1")
        return { rows: db.agents.filter((a) => a.enabled && (isId ? a.id === v : a.slug === v)) }
      }
      if (s.startsWith("SELECT * FROM agents WHERE id = $1")
          || s.startsWith("SELECT * FROM agents WHERE slug = $1")) {
        const [v] = params as [string]
        const isId = s.includes("id = $1")
        return { rows: db.agents.filter((a) => (isId ? a.id === v : a.slug === v)) }
      }
      if (s.startsWith("SELECT id FROM agents WHERE id = $1")
          || s.startsWith("SELECT id FROM agents WHERE slug = $1")) {
        const [v] = params as [string]
        const isId = s.includes("id = $1")
        const a = db.agents.find((x) => (isId ? x.id === v : x.slug === v))
        return { rows: a ? [{ id: a.id }] : [] }
      }
      if (s.startsWith("SELECT model FROM agents WHERE id = $1")) {
        const [id] = params as [string]
        const a = db.agents.find((x) => x.id === id)
        return { rows: a ? [{ model: a.model }] : [] }
      }

      // ── INSERT agent ───────────────────────────────────────────────
      if (s.startsWith("INSERT INTO agents")) {
        const [name, slug, description, system_prompt, goal_template, assistant_id,
          model, max_iterations, max_cost_usd, timeout_minutes, tools, config, is_template] =
          params as [string, string, string | null, string, string | null, string,
            string | null, number, number, number, string[], string, boolean]
        if (db.agents.some((a) => a.slug === slug)) {
          throw new Error('duplicate key value violates unique constraint "agents_slug_key"')
        }
        const row = makeAgent({
          id: `agent-${db.agents.length + 1}`, name, slug, description,
          system_prompt, goal_template, assistant_id, model,
          max_iterations, max_cost_usd: String(max_cost_usd), timeout_minutes,
          tools, config: JSON.parse(config), is_template,
        })
        db.agents.push(row)
        return { rows: [row] }
      }

      // ── UPDATE agents SET ... RETURNING * (PUT) ───────────────────
      if (s.startsWith("UPDATE agents SET") && s.includes("RETURNING *")) {
        const id = params[params.length - 1] as string
        const a = db.agents.find((x) => x.id === id || x.slug === id)
        if (!a) return { rows: [] }
        const setPart = s.substring(s.indexOf("SET") + 3, s.indexOf("WHERE"))
        for (const frag of setPart.split(",")) {
          const m = frag.trim().match(/^(\w+) = \$(\d+)$/)
          if (m) (a as unknown as Record<string, unknown>)[m[1]] = params[parseInt(m[2], 10) - 1]
        }
        return { rows: [a] }
      }

      // ── UPDATE agents SET ... (PATCH settings, no RETURNING) ───────
      if (s.startsWith("UPDATE agents SET")) {
        return { rows: [] }
      }

      // ── DELETE agent ───────────────────────────────────────────────
      if (s.startsWith("DELETE FROM agents WHERE id = $1")
          || s.startsWith("DELETE FROM agents WHERE slug = $1")) {
        const [v] = params as [string]
        const isId = s.includes("id = $1")
        const target = db.agents.find((a) => (isId ? a.id === v : a.slug === v))
        if (!target) return { rows: [] }
        db.agents = db.agents.filter((a) => a !== target)
        return { rows: [{ id: target.id }] }
      }

      // ── INSERT agent_runs ──────────────────────────────────────────
      if (s.startsWith("INSERT INTO agent_runs")) {
        const [agent_id, goal, context, max_duration_seconds, max_iterations, max_cost_usd] =
          params as [string, string, string, number, number | null, number | null]
        const row = makeRun({
          id: `run-${db.runs.length + 1}`, agent_id, goal, status: "pending",
          context: JSON.parse(context), max_duration_seconds,
          max_iterations, max_cost_usd: max_cost_usd === null ? null : String(max_cost_usd),
        })
        db.runs.push(row)
        return { rows: [row] }
      }

      // ── GET /v1/agents/:idOrSlug/runs ──────────────────────────────
      if (s.startsWith("SELECT * FROM agent_runs WHERE agent_id = $1 ORDER BY")) {
        const [aid] = params as [string]
        return { rows: db.runs.filter((r) => r.agent_id === aid) }
      }

      // ── GET /v1/agent-runs/active ──────────────────────────────────
      if (s.includes("FROM agent_runs r JOIN agents a") && s.includes("r.status IN ('running', 'paused', 'awaiting_input', 'pending')")) {
        const active = db.runs.filter((r) => ["running", "paused", "awaiting_input", "pending"].includes(r.status))
        return {
          rows: active.map((r) => ({ ...r, agent_name: db.agents.find((a) => a.id === r.agent_id)?.name ?? "x" })),
        }
      }

      // ── GET /v1/agent-runs/history ─────────────────────────────────
      if (s.includes("FROM agent_runs r") && s.includes("COALESCE(sc.cnt, 0) AS step_count")) {
        const done = db.runs.filter((r) => ["completed", "failed", "cancelled"].includes(r.status))
        return {
          rows: done.map((r) => ({
            ...r,
            agent_name: db.agents.find((a) => a.id === r.agent_id)?.name ?? "x",
            agent_slug: db.agents.find((a) => a.id === r.agent_id)?.slug ?? "x",
            step_count: String(db.steps.filter((st) => st.run_id === r.id).length),
          })),
        }
      }
      if (s.startsWith("SELECT COUNT(*) AS count FROM agent_runs WHERE status IN ('completed', 'failed', 'cancelled')")) {
        return { rows: [{ count: String(db.runs.filter((r) => ["completed", "failed", "cancelled"].includes(r.status)).length) }] }
      }

      // ── GET /v1/agent-runs (list, optional status filter) ──────────
      if (s.includes("FROM agent_runs r JOIN agents a") && s.includes("a.slug AS agent_slug")) {
        let rows = [...db.runs]
        if (s.includes("WHERE r.status = $3")) {
          const status = params[2] as string
          rows = rows.filter((r) => r.status === status)
        }
        return {
          rows: rows.map((r) => ({
            ...r,
            agent_name: db.agents.find((a) => a.id === r.agent_id)?.name ?? "x",
            agent_slug: db.agents.find((a) => a.id === r.agent_id)?.slug ?? "x",
          })),
        }
      }

      // ── GET /v1/agent-runs/:runId (single, big join) ───────────────
      if (s.includes("FROM agent_runs r") && s.includes("LEFT JOIN tasks t ON r.task_id = t.id")) {
        const [id] = params as [string]
        const r = db.runs.find((x) => x.id === id)
        if (!r) return { rows: [] }
        const a = db.agents.find((x) => x.id === r.agent_id)
        return {
          rows: [{
            ...r,
            agent_name: a?.name ?? "x", agent_slug: a?.slug ?? "x",
            agent_max_iterations: a?.max_iterations ?? 50,
            agent_max_cost_usd: a?.max_cost_usd ?? "5.00",
            task_lifecycle_phase: null, task_error_details: null,
          }],
        }
      }

      // ── SSE init query (r.*, a.name) ───────────────────────────────
      if (s.startsWith("SELECT r.*, a.name AS agent_name FROM agent_runs r JOIN agents a") && s.includes("WHERE r.id = $1")) {
        const [id] = params as [string]
        const r = db.runs.find((x) => x.id === id)
        if (!r) return { rows: [] }
        return { rows: [{ ...r, agent_name: db.agents.find((a) => a.id === r.agent_id)?.name ?? "x" }] }
      }

      // ── steps for a run ────────────────────────────────────────────
      if (s.startsWith("SELECT * FROM agent_steps WHERE run_id = $1")) {
        const [rid] = params as [string]
        return { rows: db.steps.filter((st) => st.run_id === rid) }
      }
      if (s.startsWith("INSERT INTO agent_steps")) {
        return { rows: [] }
      }

      // ── pause / resume / cancel ────────────────────────────────────
      if (s.startsWith("UPDATE agent_runs SET status = 'paused'")) {
        const [id] = params as [string]
        const r = db.runs.find((x) => x.id === id && x.status === "running")
        if (!r) return { rows: [] }
        r.status = "paused"; r.paused_at = "2026-05-01T01:00:00Z"
        return { rows: [{ id: r.id }] }
      }
      if (s.includes("SET status = 'pending'") && s.includes("WHERE id = $1 AND status = 'paused'")) {
        const [id] = params as [string]
        const r = db.runs.find((x) => x.id === id && x.status === "paused")
        if (!r) return { rows: [] }
        r.status = "pending"; r.paused_at = null
        return { rows: [{ id: r.id }] }
      }
      if (s.startsWith("UPDATE agent_runs SET status = 'cancelled'")) {
        const [id] = params as [string]
        const r = db.runs.find((x) => x.id === id && ["running", "paused", "pending", "awaiting_input"].includes(x.status))
        if (!r) return { rows: [] }
        r.status = "cancelled"; r.completed_at = "2026-05-01T02:00:00Z"; r.paused_at = null
        return { rows: [{ id: r.id }] }
      }

      // ── /input: select awaiting_input run ──────────────────────────
      if (s.startsWith("SELECT * FROM agent_runs WHERE id = $1 AND status = 'awaiting_input'")) {
        const [id] = params as [string]
        return { rows: db.runs.filter((r) => r.id === id && r.status === "awaiting_input") }
      }
      // generic context bump / merge updates (no RETURNING)
      if (s.startsWith("UPDATE agent_runs SET context = context || $1")) {
        const [patch, id] = params as [string, string]
        const r = db.runs.find((x) => x.id === id)
        if (r) r.context = { ...(r.context ?? {}), ...JSON.parse(patch) }
        return { rows: [] }
      }
      if (s.startsWith("UPDATE agent_runs SET context = $1 WHERE id = $2")) {
        const [ctx, id] = params as [string, string]
        const r = db.runs.find((x) => x.id === id)
        if (r) r.context = JSON.parse(ctx)
        return { rows: [] }
      }
      if (s.startsWith("UPDATE agent_runs SET status = 'pending', current_step = current_step + 1")) {
        const [id] = params as [string]
        const r = db.runs.find((x) => x.id === id)
        if (r) { r.status = "pending"; r.current_step += 1; r.paused_at = null }
        return { rows: [] }
      }

      // ── /auto-allow/clear: select context ──────────────────────────
      if (s.startsWith("SELECT context FROM agent_runs WHERE id = $1")) {
        const [id] = params as [string]
        const r = db.runs.find((x) => x.id === id)
        return { rows: r ? [{ context: r.context ?? {} }] : [] }
      }

      // ── /settings: select agent_id ─────────────────────────────────
      if (s.startsWith("SELECT agent_id FROM agent_runs WHERE id = $1")) {
        const [id] = params as [string]
        const r = db.runs.find((x) => x.id === id)
        return { rows: r ? [{ agent_id: r.agent_id }] : [] }
      }

      return { rows: [] }
    },
  },
})

// queue.js - taskQueue.add records enqueues; no real BullMQ/Redis.
mock.module("../lib/queue.js", {
  namedExports: {
    taskQueue: { add: async (name: string, data: unknown) => { db.enqueued.push({ name, data }) } },
    kairosQueue: { add: async () => {} },
    connection: { host: "localhost", port: 6379 },
    createWorker: () => ({}),
    createKairosWorker: () => ({}),
  },
})

// model-validation.js - statically imported by the route. Toggle ok via db.
mock.module("../lib/model-validation.js", {
  namedExports: {
    validateModelForExecution: async (modelName: string) =>
      db.modelValidationOk
        ? { ok: true, name: modelName, provider: "anthropic", litellm_model: modelName }
        : { ok: false, reason: "disabled", message: `${modelName} is disabled`, details: { category: "x" } },
  },
})

// llm.js - dynamically imported in /craft-prompt. Reply varies by the
// user description so direct-JSON / fenced-JSON / mixed-text / extract
// branches are all reachable.
mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (messages: Array<{ role: string; content: string }>) => {
      // The route appends the user's `description` as the LAST user turn
      // (after any conversation history), so key off the joined user text.
      const userTurn = messages.filter((m) => m.role === "user").map((m) => m.content).join(" ")
      if (userTurn.includes("fenced")) {
        return { content: '```json\n{"ready":false,"confidence":40,"question":"Which topic?","suggestions":["A","B"]}\n```', model: "claude-haiku" }
      }
      if (userTurn.includes("mixed")) {
        return { content: 'Sure! {"ready":false,"confidence":30,"question":"What scope?"} hope that helps', model: "claude-haiku" }
      }
      if (userTurn.includes("garbage")) {
        return { content: "no json here at all ```fenced``` nope", model: "claude-haiku" }
      }
      return { content: '{"ready":true,"confidence":97,"agent_config":{"name":"Agent","goal":"g"}}', model: "claude-haiku" }
    },
  },
})

// agents/clarification.js - dynamically imported in /input. Returns a
// deterministic answer set so the in-run + pre-research branches run.
mock.module("../lib/agents/clarification.js", {
  namedExports: {
    resolveAnswers: () => [{ question_key: "direction", option_id: "A", selected_option_label: "Go", answered_at: "2026-05-01T00:00:00Z" }],
    useRecommendedDefaults: () => [{ question_key: "direction", option_id: "B", selected_option_label: "Rec", answered_at: "2026-05-01T00:00:00Z" }],
  },
})

// agents/session-auto-allow.js - dynamically imported in /input (when
// always_allow_session) and /auto-allow/clear.
mock.module("../lib/agents/session-auto-allow.js", {
  namedExports: {
    categoryForOptionId: () => "retry",
    appendAutoAllow: (rules: unknown[]) => [...(Array.isArray(rules) ? rules : []), { fingerprint: "fp-1", action_category: "retry" }],
    removeAutoAllow: (rules: Array<{ fingerprint: string }>, fp: string | null) =>
      Array.isArray(rules) && fp ? rules.filter((r) => r.fingerprint !== fp) : [],
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const agents = (await import(`../routes/agents.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(agents)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.agents = []; db.runs = []; db.steps = []; db.enqueued = []
  db.throwNext = false; db.modelValidationOk = true
}

const ID = "11111111-1111-4111-8111-111111111111"
const RUN_ID = "22222222-2222-4222-8222-222222222222"
const BAD = "not-a-uuid"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── GET /v1/agents/suggestions ───────────────────────────────────────────────
// Registered BEFORE /:idOrSlug (routing-shadow bug fixed), so the static
// quick-start list is reachable rather than being matched as a slug lookup.
test("GET /v1/agents/suggestions - returns the static quick-start list", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agents/suggestions`)
    assert.equal(res.status, 200)
    const body = await res.json() as { suggestions: Array<{ title: string; template: string; example_goal: string }> }
    assert.equal(body.suggestions.length, 8)
    assert.ok(body.suggestions.every((s) => s.title && s.template && s.example_goal))
    assert.ok(body.suggestions.some((s) => s.title === "Research a Topic"))
  } finally { await close() }
})

// ── GET /v1/agents ────────────────────────────────────────────────────────────
test("GET /v1/agents - lists enabled + template filters + include_disabled", async () => {
  reset()
  db.agents.push(
    makeAgent({ id: ID, slug: "a", is_template: false, enabled: true }),
    makeAgent({ id: "agent-tmpl", slug: "tmpl", is_template: true, enabled: true }),
    makeAgent({ id: "agent-off", slug: "off", is_template: false, enabled: false }),
  )
  db.runs.push(makeRun({ id: "r-1", agent_id: ID, status: "completed" }))
  const { baseUrl, close } = await startApp()
  try {
    const all = await (await fetch(`${baseUrl}/v1/agents`)).json() as { agents: Array<{ run_count: number; max_cost_usd: number }> }
    assert.equal(all.agents.length, 2) // enabled only
    const withRun = all.agents.find((a) => a.run_count === 1)
    assert.ok(withRun, "run_count parsed to number")
    assert.equal(typeof all.agents[0].max_cost_usd, "number")
    const tmpl = await (await fetch(`${baseUrl}/v1/agents?template=true`)).json() as { agents: unknown[] }
    assert.equal(tmpl.agents.length, 1)
    const nontmpl = await (await fetch(`${baseUrl}/v1/agents?template=false`)).json() as { agents: unknown[] }
    assert.equal(nontmpl.agents.length, 1)
    const incl = await (await fetch(`${baseUrl}/v1/agents?include_disabled=true`)).json() as { agents: unknown[] }
    assert.equal(incl.agents.length, 3)
  } finally { await close() }
})

test("GET /v1/agents - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents`)).status, 500) } finally { await close() }
})

// ── GET /v1/agents/:idOrSlug ──────────────────────────────────────────────────
test("GET /v1/agents/:idOrSlug - by id success + by slug success + 404", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID, slug: "researcher" }))
  const { baseUrl, close } = await startApp()
  try {
    const byId = await fetch(`${baseUrl}/v1/agents/${ID}`)
    assert.equal(byId.status, 200)
    const bId = await byId.json() as { id: string; max_cost_usd: number }
    assert.equal(bId.id, ID)
    assert.equal(typeof bId.max_cost_usd, "number")
    const bySlug = await fetch(`${baseUrl}/v1/agents/researcher`)
    assert.equal(bySlug.status, 200)
    assert.equal((await fetch(`${baseUrl}/v1/agents/ghost-slug`)).status, 404)
  } finally { await close() }
})

test("GET /v1/agents/:idOrSlug - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/${ID}`)).status, 500) } finally { await close() }
})

// ── POST /v1/agents ───────────────────────────────────────────────────────────
test("POST /v1/agents - missing required fields → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents`, j({ name: "X" }))).status, 400) } finally { await close() }
})

test("POST /v1/agents - success → 201 inserts with defaults", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agents`, j({ name: "Coder", slug: "coder", system_prompt: "Code." }))
    assert.equal(res.status, 201)
    const body = await res.json() as { slug: string }
    assert.equal(body.slug, "coder")
    assert.equal(db.agents.length, 1)
    assert.equal(db.agents[0].assistant_id, "general")
  } finally { await close() }
})

test("POST /v1/agents - duplicate slug → 409", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    await fetch(`${baseUrl}/v1/agents`, j({ name: "A", slug: "dup", system_prompt: "p" }))
    const res = await fetch(`${baseUrl}/v1/agents`, j({ name: "B", slug: "dup", system_prompt: "p" }))
    assert.equal(res.status, 409)
  } finally { await close() }
})

test("POST /v1/agents - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents`, j({ name: "A", slug: "s", system_prompt: "p" }))).status, 500) } finally { await close() }
})

// ── PUT /v1/agents/:idOrSlug ──────────────────────────────────────────────────
test("PUT /v1/agents/:idOrSlug - no fields → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/${ID}`, j({}, "PUT"))).status, 400) } finally { await close() }
})

test("PUT /v1/agents/:idOrSlug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/${ID}`, j({ name: "New" }, "PUT"))).status, 404) } finally { await close() }
})

test("PUT /v1/agents/:idOrSlug - updates name + tools + config → 200", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID, name: "Old" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agents/${ID}`, j({ name: "New", tools: ["web_fetch"], config: { x: 1 }, enabled: false }, "PUT"))
    assert.equal(res.status, 200)
    assert.equal(db.agents[0].name, "New")
  } finally { await close() }
})

test("PUT /v1/agents/:idOrSlug - db error → 500", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/${ID}`, j({ name: "New" }, "PUT"))).status, 500) } finally { await close() }
})

// ── DELETE /v1/agents/:idOrSlug ───────────────────────────────────────────────
test("DELETE /v1/agents/:idOrSlug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/${ID}`, { method: "DELETE" })).status, 404) } finally { await close() }
})

test("DELETE /v1/agents/:idOrSlug - success → deleted true", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agents/${ID}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { deleted: true })
    assert.equal(db.agents.length, 0)
  } finally { await close() }
})

test("DELETE /v1/agents/:idOrSlug - db error → 500", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/${ID}`, { method: "DELETE" })).status, 500) } finally { await close() }
})

// ── POST /v1/agents/:idOrSlug/runs ────────────────────────────────────────────
test("POST runs - missing goal → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/${ID}/runs`, j({}))).status, 400) } finally { await close() }
})

test("POST runs - bad max_duration_seconds → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/${ID}/runs`, j({ goal: "g", max_duration_seconds: 10 }))).status, 400) } finally { await close() }
})

test("POST runs - bad max_iterations → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/${ID}/runs`, j({ goal: "g", max_iterations: 0 }))).status, 400) } finally { await close() }
})

test("POST runs - bad max_cost_usd → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/${ID}/runs`, j({ goal: "g", max_cost_usd: 0 }))).status, 400) } finally { await close() }
})

test("POST runs - agent not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/${ID}/runs`, j({ goal: "g" }))).status, 404) } finally { await close() }
})

test("POST runs - success → 202 enqueues, echoes effective caps", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID, model: "claude-sonnet" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agents/${ID}/runs`, j({ goal: "ship it", max_duration_seconds: 600, max_iterations: 10, max_cost_usd: 2 }))
    assert.equal(res.status, 202)
    const body = await res.json() as { run_id: string; status: string; max_iterations: number; max_cost_usd: number }
    assert.equal(body.status, "pending")
    assert.equal(body.max_iterations, 10)
    assert.equal(body.max_cost_usd, 2)
    assert.equal(db.runs.length, 1)
    assert.equal(db.enqueued.length, 1)
    assert.equal(db.enqueued[0].name, "agent_run")
  } finally { await close() }
})

test("POST runs - goal template applied + double-wrap guard → 400", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID, goal_template: "Implement the following: {{goal}}", model: null }))
  const { baseUrl, close } = await startApp()
  try {
    // fresh raw goal: template applied → 202
    const ok = await fetch(`${baseUrl}/v1/agents/${ID}/runs`, j({ goal: "a parser" }))
    assert.equal(ok.status, 202)
    const okBody = await ok.json() as { goal: string }
    assert.ok(okBody.goal.startsWith("Implement the following:"))
    // already-wrapped goal: double-wrap guard → 400
    const dw = await fetch(`${baseUrl}/v1/agents/${ID}/runs`, j({ goal: "Implement the following: a parser" }))
    assert.equal(dw.status, 400)
    const dwBody = await dw.json() as { reason: string }
    assert.equal(dwBody.reason, "goal_double_wrap")
  } finally { await close() }
})

test("POST runs - model override rejected → 400", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID, model: "claude-sonnet" }))
  db.modelValidationOk = false
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agents/${ID}/runs`, j({ goal: "g", model: "claude-opus", clarification_mode: "balanced" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { reason: string }
    assert.equal(body.reason, "disabled")
  } finally { await close() }
})

test("POST runs - db error → 500", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/${ID}/runs`, j({ goal: "g" }))).status, 500) } finally { await close() }
})

// ── GET /v1/agents/:idOrSlug/runs ─────────────────────────────────────────────
test("GET agent runs - not found → 404; success lists", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/agents/${ID}/runs`)).status, 404)
    db.agents.push(makeAgent({ id: ID }))
    db.runs.push(makeRun({ id: "r-1", agent_id: ID }))
    const res = await fetch(`${baseUrl}/v1/agents/${ID}/runs?limit=5&offset=0`)
    assert.equal(res.status, 200)
    const body = await res.json() as { runs: Array<{ cost_usd: number }> }
    assert.equal(body.runs.length, 1)
    assert.equal(typeof body.runs[0].cost_usd, "number")
  } finally { await close() }
})

test("GET agent runs - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/${ID}/runs`)).status, 500) } finally { await close() }
})

// ── GET /v1/agent-runs ────────────────────────────────────────────────────────
test("GET /v1/agent-runs - lists + status filter", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID }))
  db.runs.push(makeRun({ id: "r-1", agent_id: ID, status: "running" }), makeRun({ id: "r-2", agent_id: ID, status: "completed" }))
  const { baseUrl, close } = await startApp()
  try {
    const all = await (await fetch(`${baseUrl}/v1/agent-runs`)).json() as { runs: unknown[] }
    assert.equal(all.runs.length, 2)
    const filtered = await (await fetch(`${baseUrl}/v1/agent-runs?status=completed`)).json() as { runs: unknown[] }
    assert.equal(filtered.runs.length, 1)
  } finally { await close() }
})

test("GET /v1/agent-runs - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs`)).status, 500) } finally { await close() }
})

// ── GET /v1/agent-runs/active ─────────────────────────────────────────────────
test("GET /v1/agent-runs/active - lists active states", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID }))
  db.runs.push(makeRun({ id: "r-1", agent_id: ID, status: "running" }), makeRun({ id: "r-2", agent_id: ID, status: "completed" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agent-runs/active`)
    assert.equal(res.status, 200)
    const body = await res.json() as { runs: unknown[] }
    assert.equal(body.runs.length, 1)
  } finally { await close() }
})

test("GET /v1/agent-runs/active - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/active`)).status, 500) } finally { await close() }
})

// ── GET /v1/agent-runs/history ────────────────────────────────────────────────
test("GET /v1/agent-runs/history - terminal runs with step_count + total", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID }))
  db.runs.push(makeRun({ id: "r-1", agent_id: ID, status: "completed" }))
  db.steps.push({ id: "s-1", run_id: "r-1", step_number: 1, phase: "act", observation: null, status: "completed", cost_usd: "0.1" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agent-runs/history`)
    assert.equal(res.status, 200)
    const body = await res.json() as { runs: Array<{ step_count: number }>; total: number }
    assert.equal(body.runs.length, 1)
    assert.equal(body.runs[0].step_count, 1)
    assert.equal(body.total, 1)
  } finally { await close() }
})

test("GET /v1/agent-runs/history - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/history`)).status, 500) } finally { await close() }
})

// ── GET /v1/agent-runs/:runId ─────────────────────────────────────────────────
test("GET /v1/agent-runs/:runId - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${BAD}`)).status, 400) } finally { await close() }
})

test("GET /v1/agent-runs/:runId - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}`)).status, 404) } finally { await close() }
})

test("GET /v1/agent-runs/:runId - success computes effective caps + model fields", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID, model: "claude-sonnet" }))
  db.runs.push(makeRun({
    id: RUN_ID, agent_id: ID, status: "completed",
    context: { extend_steps: 5, extend_cost: 1, model_override: "claude-opus" },
    completed_at: "2026-05-01T03:00:00Z", started_at: "2026-05-01T00:00:00Z",
    max_iterations: 10, max_cost_usd: "3.00",
  }))
  db.steps.push(
    { id: "s-1", run_id: RUN_ID, step_number: 1, phase: "think", observation: null, status: "completed", cost_usd: "0.1", model: "claude-opus", fallback_used: true },
    { id: "s-2", run_id: RUN_ID, step_number: 2, phase: "act", observation: null, status: "completed", cost_usd: "0.2", model: "claude-haiku", fallback_used: false },
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      effective_max_iterations: number; effective_max_cost_usd: number;
      active_elapsed_seconds: number | null; requested_model: string;
      active_model: string; models_used: string[]; any_fallback_used: boolean; steps: unknown[];
    }
    assert.equal(body.effective_max_iterations, 15) // 10 + 5
    assert.equal(body.effective_max_cost_usd, 4) // 3 + 1
    assert.equal(body.requested_model, "claude-opus")
    assert.equal(body.active_model, "claude-haiku") // last step with model
    assert.equal(body.any_fallback_used, true)
    assert.ok(Array.isArray(body.models_used))
    assert.equal(body.steps.length, 2)
    assert.ok(typeof body.active_elapsed_seconds === "number")
  } finally { await close() }
})

test("GET /v1/agent-runs/:runId - paused run derives elapsed from paused_at", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID }))
  db.runs.push(makeRun({
    id: RUN_ID, agent_id: ID, status: "paused", context: null,
    started_at: "2026-05-01T00:00:00Z", paused_at: "2026-05-01T00:10:00Z",
  }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { active_elapsed_seconds: number }
    assert.equal(body.active_elapsed_seconds, 600)
  } finally { await close() }
})

test("GET /v1/agent-runs/:runId - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}`)).status, 500) } finally { await close() }
})

// ── GET /v1/agent-runs/:runId/steps ───────────────────────────────────────────
test("GET steps - invalid uuid → 400; success lists", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${BAD}/steps`)).status, 400)
    db.steps.push({ id: "s-1", run_id: RUN_ID, step_number: 1, phase: "act", observation: null, status: "completed", cost_usd: "0.1" })
    const res = await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/steps?limit=10&offset=0`)
    assert.equal(res.status, 200)
    const body = await res.json() as { steps: Array<{ cost_usd: number }> }
    assert.equal(body.steps.length, 1)
    assert.equal(typeof body.steps[0].cost_usd, "number")
  } finally { await close() }
})

test("GET steps - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/steps`)).status, 500) } finally { await close() }
})

// ── POST /v1/agent-runs/:runId/pause ──────────────────────────────────────────
test("POST pause - invalid uuid → 400; not running → 404; success", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${BAD}/pause`, { method: "POST" })).status, 400)
    assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/pause`, { method: "POST" })).status, 404)
    db.runs.push(makeRun({ id: RUN_ID, status: "running" }))
    const res = await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/pause`, { method: "POST" })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { paused: true })
    assert.equal(db.runs[0].status, "paused")
  } finally { await close() }
})

test("POST pause - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/pause`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── POST /v1/agent-runs/:runId/resume ─────────────────────────────────────────
test("POST resume - invalid uuid → 400; not paused → 404; success enqueues", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${BAD}/resume`, { method: "POST" })).status, 400)
    assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/resume`, { method: "POST" })).status, 404)
    db.runs.push(makeRun({ id: RUN_ID, status: "paused" }))
    const res = await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/resume`, { method: "POST" })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { resumed: true })
    assert.equal(db.runs[0].status, "pending")
    assert.equal(db.enqueued.length, 1)
  } finally { await close() }
})

test("POST resume - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/resume`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── POST /v1/agent-runs/:runId/cancel ─────────────────────────────────────────
test("POST cancel - invalid uuid → 400; terminal → 404; success", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${BAD}/cancel`, { method: "POST" })).status, 400)
    assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/cancel`, { method: "POST" })).status, 404)
    db.runs.push(makeRun({ id: RUN_ID, status: "running" }))
    const res = await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/cancel`, { method: "POST" })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { cancelled: true })
    assert.equal(db.runs[0].status, "cancelled")
  } finally { await close() }
})

test("POST cancel - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/cancel`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── POST /v1/agent-runs/:runId/input ──────────────────────────────────────────
test("POST input - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${BAD}/input`, j({ message: "m" }))).status, 400) } finally { await close() }
})

test("POST input - missing message (non-clarification) → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/input`, j({}))).status, 400) } finally { await close() }
})

test("POST input - bad extend_duration_seconds → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/input`, j({ message: "m", extend_duration_seconds: 5 }))).status, 400) } finally { await close() }
})

test("POST input - run not awaiting → 404", async () => {
  reset()
  db.runs.push(makeRun({ id: RUN_ID, status: "running" }))
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/input`, j({ message: "m" }))).status, 404) } finally { await close() }
})

test("POST input - plain message resumes (extends recorded)", async () => {
  reset()
  db.runs.push(makeRun({ id: RUN_ID, status: "awaiting_input", current_step: 3, context: {}, paused_at: "2026-05-01T00:05:00Z" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/input`, j({ message: "continue", extend_steps: 5, extend_cost: 1, extend_duration_seconds: 600 }))
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { resumed: true })
    assert.equal(db.runs[0].status, "pending")
    assert.equal(db.runs[0].current_step, 4)
    assert.equal(db.enqueued.length, 1)
    const ctx = db.runs[0].context as Record<string, unknown>
    assert.equal(ctx.extend_steps, 5)
  } finally { await close() }
})

test("POST input - pre-research clarification with answers resumes", async () => {
  reset()
  db.runs.push(makeRun({
    id: RUN_ID, status: "awaiting_input", current_step: 0,
    context: { clarification_questions: [{ key: "direction", recommended: "A", options: [{ id: "A", label: "Go" }] }] },
  }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/input`, j({ clarification_answers: [{ question_key: "direction", option_id: "A" }] }))
    assert.equal(res.status, 200)
    const ctx = db.runs[0].context as Record<string, unknown>
    assert.equal(ctx.clarification_done, true)
  } finally { await close() }
})

test("POST input - in-run clarification with recommended defaults + always_allow_session", async () => {
  reset()
  db.runs.push(makeRun({
    id: RUN_ID, status: "awaiting_input", current_step: 1,
    context: {
      clarification_in_run: true,
      clarification_questions: [{ key: "direction", recommended: "A", options: [{ id: "A", label: "Go" }, { id: "B", label: "Rec" }] }],
      clarification_trigger_meta: { question_type: "tool_recovery", tool_name: "code_execute", error_class: "e", plan_phase: "execute" },
      in_run_pending_plan_item: "step-1",
      session_auto_allows: [],
    },
  }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/input`, j({ use_recommended_defaults: true, always_allow_session: true }))
    assert.equal(res.status, 200)
    const ctx = db.runs[0].context as Record<string, unknown>
    assert.equal(ctx.clarification_in_run, false)
    assert.ok(Array.isArray(ctx.in_run_clarification_history))
    assert.equal((ctx.in_run_clarification_history as unknown[]).length, 1)
    assert.ok(Array.isArray(ctx.session_auto_allows))
    assert.equal((ctx.session_auto_allows as unknown[]).length, 1)
  } finally { await close() }
})

test("POST input - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/input`, j({ message: "m" }))).status, 500) } finally { await close() }
})

// ── POST /v1/agent-runs/:runId/auto-allow/clear ───────────────────────────────
test("POST auto-allow/clear - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${BAD}/auto-allow/clear`, j({}))).status, 400) } finally { await close() }
})

test("POST auto-allow/clear - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/auto-allow/clear`, j({}))).status, 404) } finally { await close() }
})

test("POST auto-allow/clear - clear all (no fingerprint)", async () => {
  reset()
  db.runs.push(makeRun({ id: RUN_ID, context: { session_auto_allows: [{ fingerprint: "fp-1" }] } }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/auto-allow/clear`, j({}))
    assert.equal(res.status, 200)
    const body = await res.json() as { cleared: boolean; remaining_rules: number }
    assert.equal(body.cleared, true)
    assert.equal(body.remaining_rules, 0)
  } finally { await close() }
})

test("POST auto-allow/clear - clear one by fingerprint", async () => {
  reset()
  db.runs.push(makeRun({ id: RUN_ID, context: { session_auto_allows: [{ fingerprint: "fp-1" }, { fingerprint: "fp-2" }] } }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/auto-allow/clear`, j({ fingerprint: "fp-1" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { remaining_rules: number }
    assert.equal(body.remaining_rules, 1)
  } finally { await close() }
})

test("POST auto-allow/clear - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/auto-allow/clear`, j({}))).status, 500) } finally { await close() }
})

// ── PATCH /v1/agent-runs/:runId/settings ──────────────────────────────────────
test("PATCH settings - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${BAD}/settings`, j({ max_iterations: 5 }, "PATCH"))).status, 400) } finally { await close() }
})

test("PATCH settings - run not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/settings`, j({ max_iterations: 5 }, "PATCH"))).status, 404) } finally { await close() }
})

test("PATCH settings - no settings → 400", async () => {
  reset()
  db.runs.push(makeRun({ id: RUN_ID }))
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/settings`, j({}, "PATCH"))).status, 400) } finally { await close() }
})

test("PATCH settings - updates → 200", async () => {
  reset()
  db.runs.push(makeRun({ id: RUN_ID, agent_id: ID }))
  db.agents.push(makeAgent({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/settings`, j({ max_iterations: 99, max_cost_usd: 9, timeout_minutes: 60 }, "PATCH"))
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { updated: true })
  } finally { await close() }
})

test("PATCH settings - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/settings`, j({ max_iterations: 5 }, "PATCH"))).status, 500) } finally { await close() }
})

// ── POST /v1/agents/craft-prompt ──────────────────────────────────────────────
test("POST craft-prompt - missing description → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/craft-prompt`, j({}))).status, 400) } finally { await close() }
})

test("POST craft-prompt - missing model → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agents/craft-prompt`, j({ description: "build a thing" }))).status, 400) } finally { await close() }
})

test("POST craft-prompt - model rejected → 400", async () => {
  reset()
  db.modelValidationOk = false
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agents/craft-prompt`, j({ description: "x", model: "claude-opus" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { reason: string }
    assert.equal(body.reason, "disabled")
  } finally { await close() }
})

test("POST craft-prompt - direct JSON parse success", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agents/craft-prompt`, j({ description: "make an agent", model: "claude-haiku" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { ready: boolean }
    assert.equal(body.ready, true)
  } finally { await close() }
})

test("POST craft-prompt - fenced JSON stripped + history passed", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agents/craft-prompt`, j({
      description: "fenced please", model: "claude-haiku",
      context: [{ role: "user", content: "earlier" }, { role: "assistant", content: "reply" }],
    }))
    assert.equal(res.status, 200)
    const body = await res.json() as { ready: boolean; question: string }
    assert.equal(body.ready, false)
    assert.equal(body.question, "Which topic?")
  } finally { await close() }
})

test("POST craft-prompt - mixed text → extracted JSON object", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agents/craft-prompt`, j({ description: "mixed output", model: "claude-haiku" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { question: string }
    assert.equal(body.question, "What scope?")
  } finally { await close() }
})

test("POST craft-prompt - garbage → fallback question shape", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/agents/craft-prompt`, j({ description: "garbage output", model: "claude-haiku" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { ready: boolean; confidence: number }
    assert.equal(body.ready, false)
    assert.equal(body.confidence, 0)
  } finally { await close() }
})

// ── GET /v1/agent-runs/:runId/events (SSE) ────────────────────────────────────
test("GET events - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/agent-runs/${BAD}/events`)).status, 400) } finally { await close() }
})

test("GET events - streams initial state, then client aborts", async () => {
  reset()
  db.agents.push(makeAgent({ id: ID }))
  db.runs.push(makeRun({ id: RUN_ID, agent_id: ID, status: "running" }))
  const { baseUrl, close } = await startApp()
  try {
    const controller = new AbortController()
    const res = await fetch(`${baseUrl}/v1/agent-runs/${RUN_ID}/events`, { signal: controller.signal })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("content-type"), "text/event-stream")
    // Read just the first chunk (the init event) then abort so the
    // 2s poll loop doesn't keep the connection open.
    const reader = res.body!.getReader()
    const { value } = await reader.read()
    const chunk = new TextDecoder().decode(value)
    assert.ok(chunk.includes('"type":"init"'))
    assert.ok(chunk.includes(RUN_ID))
    await reader.cancel()
    controller.abort()
  } finally { await close() }
})
