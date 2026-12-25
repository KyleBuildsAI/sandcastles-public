/**
 * Workflow route tests (services/api/src/routes/workflows.ts).
 *
 * Harness mirrors schedules-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), the five workflow trigger-sync modules
 * (schedule/webhook/chat/file/event), and the dynamically-imported
 * model-validation.js, llm.js, workflows/executor.js, and
 * workflows/sandbox-sweep.js. Uses the REAL validation.js (UUID_REGEX)
 * and the route's own pure helpers (extractJson / validateGraph) so
 * those branches are exercised live.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface WorkflowRow {
  id: string; name: string; slug: string; description: string | null;
  nodes: unknown; edges: unknown; project_id: string | null;
  enabled: boolean; created_at: string; updated_at: string;
}

function makeWorkflow(over: Partial<WorkflowRow> = {}): WorkflowRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Pipeline", slug: "pipeline", description: null,
    nodes: [], edges: [], project_id: null, enabled: true,
    created_at: "2026-05-01T00:00:00Z", updated_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

interface RunRow {
  id: string; workflow_id: string; status: string;
  started_at: string; completed_at: string | null;
}

const db = {
  workflows: [] as WorkflowRow[],
  runs: [] as RunRow[],
  throwNext: false,
  // toggles for dynamically-imported deps
  modelValidationOk: true,
  // executor.js outcome toggles
  executeStatus: "succeeded" as "succeeded" | "failed" | "paused",
  executeThrow: false,
  testNodeThrow: false,
  resumeOutcome: "ok" as "ok" | "not_found" | "conflict" | "failed" | "throw",
  retryOutcome: "ok" as "ok" | "not_found" | "conflict" | "throw",
  sweepThrow: false,
  // llm.js content toggle
  llmMode: "valid" as "valid" | "fenced" | "badjson" | "nograph" | "notrigger",
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── GET /v1/workflows list (with node/edge counts) ─────────────
      if (s.startsWith("SELECT w.*, jsonb_array_length")) {
        return {
          rows: db.workflows.map((w) => ({
            ...w,
            node_count: String(Array.isArray(w.nodes) ? w.nodes.length : 0),
            edge_count: String(Array.isArray(w.edges) ? w.edges.length : 0),
          })),
        }
      }

      // ── GET /v1/workflows/runs cross-workflow list ─────────────────
      if (s.startsWith("SELECT r.id, r.workflow_id, r.status, r.triggered_by")) {
        const rows = db.runs.map((r) => {
          const wf = db.workflows.find((w) => w.id === r.workflow_id)
          return {
            id: r.id, workflow_id: r.workflow_id, status: r.status, triggered_by: "manual",
            started_at: r.started_at, completed_at: r.completed_at, duration_ms: 1, cost_usd: "0",
            error_message: null, workflow_name: wf?.name ?? "n", workflow_slug: wf?.slug ?? "s",
          }
        })
        return { rows }
      }
      if (s.startsWith("SELECT status, COUNT(*)::text AS n FROM workflow_runs GROUP BY status")) {
        const byStatus: Record<string, number> = {}
        for (const r of db.runs) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1
        return { rows: Object.entries(byStatus).map(([status, n]) => ({ status, n: String(n) })) }
      }

      // ── single workflow by id or slug ──────────────────────────────
      if (s === "SELECT * FROM workflows WHERE id = $1" || s === "SELECT * FROM workflows WHERE slug = $1") {
        const [val] = params as [string]
        const col = s.includes("id =") ? "id" : "slug"
        return { rows: db.workflows.filter((w) => (col === "id" ? w.id === val : w.slug === val)) }
      }

      // ── id-only probe used by /execute and /:idOrSlug/runs ─────────
      if (s === "SELECT id FROM workflows WHERE id = $1" || s === "SELECT id FROM workflows WHERE slug = $1") {
        const [val] = params as [string]
        const col = s.includes("id =") ? "id" : "slug"
        const w = db.workflows.find((x) => (col === "id" ? x.id === val : x.slug === val))
        return { rows: w ? [{ id: w.id }] : [] }
      }

      // ── insert ─────────────────────────────────────────────────────
      if (s.startsWith("INSERT INTO workflows")) {
        const [name, slug, description, nodes, edges, projectId] =
          params as [string, string, string | null, string, string, string | null]
        if (db.workflows.some((w) => w.slug === slug)) {
          throw new Error('duplicate key value violates unique constraint "workflows_slug_key"')
        }
        const row = makeWorkflow({
          id: `wf-${db.workflows.length + 1}`, name, slug, description,
          nodes: JSON.parse(nodes), edges: JSON.parse(edges), project_id: projectId,
        })
        db.workflows.push(row)
        return { rows: [row] }
      }

      // ── update (dynamic SET) ───────────────────────────────────────
      if (s.startsWith("UPDATE workflows SET") && s.includes("RETURNING *")) {
        const col = s.includes("WHERE id =") ? "id" : "slug"
        const val = params[params.length - 1] as string
        const row = db.workflows.find((w) => (col === "id" ? w.id === val : w.slug === val))
        if (!row) return { rows: [] }
        const setPart = s.substring(s.indexOf("SET") + 3, s.indexOf("WHERE"))
        for (const frag of setPart.split(",")) {
          const m = frag.trim().match(/^(\w+) = \$(\d+)$/)
          if (m) {
            const raw = params[parseInt(m[2], 10) - 1]
            const key = m[1]
            let value: unknown = raw
            if ((key === "nodes" || key === "edges") && typeof raw === "string") {
              value = JSON.parse(raw)
            }
            (row as unknown as Record<string, unknown>)[key] = value
          }
        }
        return { rows: [row] }
      }

      // ── delete ─────────────────────────────────────────────────────
      if (s.startsWith("DELETE FROM workflows WHERE")) {
        const col = s.includes("WHERE id =") ? "id" : "slug"
        const [val] = params as [string]
        const row = db.workflows.find((w) => (col === "id" ? w.id === val : w.slug === val))
        db.workflows = db.workflows.filter((w) => w !== row)
        return { rows: row ? [{ id: row.id }] : [] }
      }

      // ── run detail ─────────────────────────────────────────────────
      if (s.startsWith("SELECT * FROM workflow_runs WHERE id = $1")) {
        const [id] = params as [string]
        const r = db.runs.find((x) => x.id === id)
        return { rows: r ? [{ ...r, payload: {}, output: {}, error_message: null, duration_ms: 1, cost_usd: "0" }] : [] }
      }
      if (s.startsWith("SELECT id FROM workflow_runs WHERE id = $1")) {
        const [id] = params as [string]
        const r = db.runs.find((x) => x.id === id)
        return { rows: r ? [{ id: r.id }] : [] }
      }
      if (s.startsWith("SELECT id, node_id, node_type")) return { rows: [] }
      if (s.startsWith("SELECT id, checkpoint_node_id")) return { rows: [] }
      if (s.startsWith("SELECT id, group_node_id, instance_index")) return { rows: [] }
      if (s.startsWith("SELECT id, status, started_at, completed_at, duration_ms")) {
        const [wid] = params as [string]
        return { rows: db.runs.filter((r) => r.workflow_id === wid) }
      }

      // ── registry loads (loadRegistry) ──────────────────────────────
      if (s.includes("FROM assistants WHERE enabled = true")) return { rows: [{ slug: "summarizer", name: "Summarizer" }] }
      if (s.includes("FROM agents ORDER BY name")) return { rows: [] }
      if (s.includes("FROM tools WHERE enabled = true")) return { rows: [{ slug: "fetch", name: "Fetch" }] }
      if (s.includes("FROM mcp_servers ORDER BY name")) return { rows: [] }
      if (s.includes("FROM skills WHERE enabled = true")) return { rows: [] }

      return { rows: [] }
    },
  },
})

// ── trigger-sync modules - statically imported by the route. All are
// fire-and-forget (the route .catch()es them); make them resolve.
mock.module("../lib/workflows/schedule-sync.js", {
  namedExports: { syncSchedulesForWorkflow: async () => undefined },
})
mock.module("../lib/workflows/webhook-sync.js", {
  namedExports: { syncWebhooksForWorkflow: async () => undefined },
})
mock.module("../lib/workflows/chat-trigger-sync.js", {
  namedExports: { syncChatTriggersForWorkflow: async () => undefined },
})
mock.module("../lib/workflows/file-trigger-sync.js", {
  namedExports: { syncFileTriggersForWorkflow: async () => undefined },
})
mock.module("../lib/workflows/event-trigger-sync.js", {
  namedExports: { syncEventTriggersForWorkflow: async () => undefined },
})

// model-validation.js - dynamically imported inside /generate when a
// non-default model override is supplied.
mock.module("../lib/model-validation.js", {
  namedExports: {
    validateModelForExecution: async (modelName: string) =>
      db.modelValidationOk
        ? { ok: true, name: modelName, provider: "anthropic", litellm_model: modelName }
        : { ok: false, reason: "disabled", message: `${modelName} is disabled`, details: { category: "x" } },
  },
})

// llm.js - dynamically imported inside /generate. Returns a graph JSON
// body the route then parses + validates; db.llmMode flips the shape so
// fenced-stripping, JSON-parse failure, and validateGraph branches are
// reachable.
const VALID_GRAPH = JSON.stringify({
  nodes: [
    { id: "t1", type: "trigger", position: { x: 100, y: 100 }, data: { label: "Start" } },
    { id: "o1", type: "output", position: { x: 320, y: 100 }, data: { label: "Done" } },
  ],
  edges: [{ id: "e-0", source: "t1", target: "o1", animated: true }],
})
mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async () => {
      let content: string
      switch (db.llmMode) {
        case "fenced": content = "```json\n" + VALID_GRAPH + "\n```"; break
        case "badjson": content = "this is not json at all {"; break
        case "nograph": content = JSON.stringify({ nope: true }); break
        case "notrigger": content = JSON.stringify({
          nodes: [{ id: "o1", type: "output", position: { x: 1, y: 1 }, data: { label: "Done" } }],
          edges: [],
        }); break
        default: content = VALID_GRAPH
      }
      return {
        content, model: "claude-sonnet-4-6", input_tokens: 10, output_tokens: 20,
        cost_usd: 0.001, routing_reason: "direct", fallback_used: false,
      }
    },
  },
})

// workflows/executor.js - dynamically imported by /test-node, /execute,
// resume, retry. ResumeError / RetryError carry a `code` the route maps
// to 404/409.
class ResumeError extends Error {
  code: "not_found" | "conflict"
  constructor(code: "not_found" | "conflict", message: string) {
    super(message); this.code = code; this.name = "ResumeError"
  }
}
class RetryError extends Error {
  code: "not_found" | "conflict"
  constructor(code: "not_found" | "conflict", message: string) {
    super(message); this.code = code; this.name = "RetryError"
  }
}
mock.module("../lib/workflows/executor.js", {
  namedExports: {
    ResumeError,
    RetryError,
    runNodeStandalone: async (node: { type: string }) => {
      if (db.testNodeThrow) throw new Error("node blew up")
      return { output: { ran: node.type }, durationMs: 3 }
    },
    executeWorkflow: async (workflowId: string) => {
      if (db.executeThrow) throw new Error("executor exploded")
      return { runId: "run-1", status: db.executeStatus, output: { workflowId }, error: db.executeStatus === "failed" ? "boom" : null, durationMs: 5 }
    },
    resumeWorkflow: async (runId: string) => {
      if (db.resumeOutcome === "throw") throw new Error("resume exploded")
      if (db.resumeOutcome === "not_found") throw new ResumeError("not_found", "Checkpoint not found")
      if (db.resumeOutcome === "conflict") throw new ResumeError("conflict", "Checkpoint already resumed")
      return { runId, status: db.resumeOutcome === "failed" ? "failed" : "succeeded", output: {}, error: null, durationMs: 5 }
    },
    retryInstance: async (runId: string, instanceId: string, retriedBy: string) => {
      if (db.retryOutcome === "throw") throw new Error("retry exploded")
      if (db.retryOutcome === "not_found") throw new RetryError("not_found", "Instance not found")
      if (db.retryOutcome === "conflict") throw new RetryError("conflict", "Instance is not failed")
      return { instance: { id: instanceId, retriedBy }, groupOutput: [] }
    },
  },
})

// workflows/sandbox-sweep.js - dynamically imported by /sandbox/sweep.
mock.module("../lib/workflows/sandbox-sweep.js", {
  namedExports: {
    sweepOrphanedSandboxes: async () => {
      if (db.sweepThrow) throw new Error("sweep exploded")
      return { swept: [], skipped: [], errors: [], totalBytesFreed: 0 }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const workflows = (await import(`../routes/workflows.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(workflows)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.workflows = []; db.runs = []
  db.throwNext = false; db.modelValidationOk = true
  db.executeStatus = "succeeded"; db.executeThrow = false; db.testNodeThrow = false
  db.resumeOutcome = "ok"; db.retryOutcome = "ok"; db.sweepThrow = false
  db.llmMode = "valid"
}

const ID = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const RUN = "33333333-3333-4333-8333-333333333333"
const BAD = "not-a-uuid"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── GET /v1/workflows ───────────────────────────────────────────────────────
test("GET /v1/workflows - list with parsed node/edge counts", async () => {
  reset()
  db.workflows.push(makeWorkflow({ id: ID, nodes: [{ id: "n1" }], edges: [{ id: "e1" }] }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows`)
    assert.equal(res.status, 200)
    const body = await res.json() as { workflows: Array<{ node_count: number; edge_count: number }> }
    assert.equal(body.workflows.length, 1)
    assert.equal(body.workflows[0].node_count, 1)
    assert.equal(body.workflows[0].edge_count, 1)
  } finally { await close() }
})

test("GET /v1/workflows - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows`)).status, 500) } finally { await close() }
})

// ── GET /v1/workflows/runs ────────────────────────────────────────────────────
test("GET /v1/workflows/runs - list with filters + status counts", async () => {
  reset()
  db.workflows.push(makeWorkflow({ id: ID, name: "Alpha", slug: "alpha" }))
  db.runs.push({ id: RUN, workflow_id: ID, status: "succeeded", started_at: "2026-05-02T00:00:00Z", completed_at: "2026-05-02T00:01:00Z" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/runs?status=succeeded&triggered_by=manual&search=alph&limit=10&offset=0`)
    assert.equal(res.status, 200)
    const body = await res.json() as { runs: unknown[]; counts: Record<string, number> }
    assert.equal(body.runs.length, 1)
    assert.equal(body.counts.succeeded, 1)
  } finally { await close() }
})

test("GET /v1/workflows/runs - bad limit/offset fall back to defaults", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/runs?limit=-5&offset=-3`)
    assert.equal(res.status, 200)
  } finally { await close() }
})

test("GET /v1/workflows/runs - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs`)).status, 500) } finally { await close() }
})

// ── GET /v1/workflows/:idOrSlug ───────────────────────────────────────────────
test("GET /v1/workflows/:idOrSlug - by uuid success", async () => {
  reset()
  db.workflows.push(makeWorkflow({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { id: string }
    assert.equal(body.id, ID)
  } finally { await close() }
})

test("GET /v1/workflows/:idOrSlug - by slug success", async () => {
  reset()
  db.workflows.push(makeWorkflow({ id: ID, slug: "my-flow" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/my-flow`)
    assert.equal(res.status, 200)
  } finally { await close() }
})

test("GET /v1/workflows/:idOrSlug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/${ID}`)).status, 404) } finally { await close() }
})

test("GET /v1/workflows/:idOrSlug - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/${ID}`)).status, 500) } finally { await close() }
})

// ── POST /v1/workflows ─────────────────────────────────────────────────────────
test("POST /v1/workflows - success → 201", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows`, j({ name: "New", slug: "new-flow", nodes: [{ id: "n" }], edges: [] }))
    assert.equal(res.status, 201)
    const body = await res.json() as { slug: string }
    assert.equal(body.slug, "new-flow")
    assert.equal(db.workflows.length, 1)
  } finally { await close() }
})

test("POST /v1/workflows - missing name → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows`, j({ slug: "x" }))).status, 400) } finally { await close() }
})

test("POST /v1/workflows - missing slug → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows`, j({ name: "x" }))).status, 400) } finally { await close() }
})

test("POST /v1/workflows - duplicate slug → 409", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    await fetch(`${baseUrl}/v1/workflows`, j({ name: "A", slug: "dup" }))
    const res = await fetch(`${baseUrl}/v1/workflows`, j({ name: "B", slug: "dup" }))
    assert.equal(res.status, 409)
  } finally { await close() }
})

test("POST /v1/workflows - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows`, j({ name: "x", slug: "y" }))).status, 500) } finally { await close() }
})

// ── PUT /v1/workflows/:idOrSlug ───────────────────────────────────────────────
test("PUT /v1/workflows/:idOrSlug - updates fields + syncs → 200", async () => {
  reset()
  db.workflows.push(makeWorkflow({ id: ID, name: "Old" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/${ID}`, j({ name: "New", description: "d", nodes: [{ id: "x" }], edges: [], enabled: false }, "PUT"))
    assert.equal(res.status, 200)
    assert.equal(db.workflows[0].name, "New")
    assert.equal(db.workflows[0].enabled, false)
  } finally { await close() }
})

test("PUT /v1/workflows/:idOrSlug - by slug, no updatable fields still updates timestamp", async () => {
  reset()
  db.workflows.push(makeWorkflow({ id: ID, slug: "stay" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/stay`, j({}, "PUT"))
    assert.equal(res.status, 200)
  } finally { await close() }
})

test("PUT /v1/workflows/:idOrSlug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/${ID}`, j({ name: "x" }, "PUT"))).status, 404) } finally { await close() }
})

test("PUT /v1/workflows/:idOrSlug - db error → 500", async () => {
  reset()
  db.workflows.push(makeWorkflow({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/${ID}`, j({ name: "x" }, "PUT"))).status, 500) } finally { await close() }
})

// ── DELETE /v1/workflows/:idOrSlug ────────────────────────────────────────────
test("DELETE /v1/workflows/:idOrSlug - success → 200", async () => {
  reset()
  db.workflows.push(makeWorkflow({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/${ID}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    const body = await res.json() as { deleted: boolean }
    assert.equal(body.deleted, true)
    assert.equal(db.workflows.length, 0)
  } finally { await close() }
})

test("DELETE /v1/workflows/:idOrSlug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/${ID}`, { method: "DELETE" })).status, 404) } finally { await close() }
})

test("DELETE /v1/workflows/:idOrSlug - db error → 500", async () => {
  reset()
  db.workflows.push(makeWorkflow({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/${ID}`, { method: "DELETE" })).status, 500) } finally { await close() }
})

// ── POST /v1/workflows/generate ───────────────────────────────────────────────
test("POST /v1/workflows/generate - missing description → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/generate`, j({}))).status, 400) } finally { await close() }
})

test("POST /v1/workflows/generate - blank description → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/generate`, j({ description: "   " }))).status, 400) } finally { await close() }
})

test("POST /v1/workflows/generate - description too long → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/generate`, j({ description: "x".repeat(50001) }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/workflows/generate - success default model → graph", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/generate`, j({ description: "fetch then summarize" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { nodes: unknown[]; edges: unknown[]; cost_usd: number; tokens: { input: number; output: number } }
    assert.equal(body.nodes.length, 2)
    assert.equal(body.edges.length, 1)
    assert.equal(body.cost_usd, 0.001)
    assert.equal(body.tokens.input, 10)
  } finally { await close() }
})

test("POST /v1/workflows/generate - retry flag + fenced JSON stripped → graph", async () => {
  reset()
  db.llmMode = "fenced"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/generate`, j({ description: "do it", retry: true }))
    assert.equal(res.status, 200)
    const body = await res.json() as { nodes: unknown[] }
    assert.equal(body.nodes.length, 2)
  } finally { await close() }
})

test("POST /v1/workflows/generate - model override validated then used", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/generate`, j({ description: "do it", model: "claude-opus" }))
    assert.equal(res.status, 200)
  } finally { await close() }
})

test("POST /v1/workflows/generate - rejected model override → 400", async () => {
  reset()
  db.modelValidationOk = false
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/generate`, j({ description: "do it", model: "claude-opus" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { reason: string }
    assert.equal(body.reason, "disabled")
  } finally { await close() }
})

test("POST /v1/workflows/generate - non-JSON output → 500", async () => {
  reset()
  db.llmMode = "badjson"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/generate`, j({ description: "do it" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("not valid JSON"))
  } finally { await close() }
})

test("POST /v1/workflows/generate - graph missing nodes array → 500", async () => {
  reset()
  db.llmMode = "nograph"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/generate`, j({ description: "do it" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("missing 'nodes'"))
  } finally { await close() }
})

test("POST /v1/workflows/generate - graph with no trigger → 500", async () => {
  reset()
  db.llmMode = "notrigger"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/generate`, j({ description: "do it" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("no trigger node"))
  } finally { await close() }
})

// ── POST /v1/workflows/test-node ──────────────────────────────────────────────
test("POST /v1/workflows/test-node - missing node.type → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/test-node`, j({ node: {} }))).status, 400) } finally { await close() }
})

test("POST /v1/workflows/test-node - success → ok:true", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/test-node`, j({ node: { id: "n", type: "trigger", data: {} }, input: {}, payload: {} }))
    assert.equal(res.status, 200)
    const body = await res.json() as { ok: boolean; output: { ran: string }; duration_ms: number }
    assert.equal(body.ok, true)
    assert.equal(body.output.ran, "trigger")
  } finally { await close() }
})

test("POST /v1/workflows/test-node - executor throws → 200 ok:false", async () => {
  reset()
  db.testNodeThrow = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/test-node`, j({ node: { type: "tool" } }))
    assert.equal(res.status, 200)
    const body = await res.json() as { ok: boolean; error: string }
    assert.equal(body.ok, false)
    assert.ok(body.error.includes("blew up"))
  } finally { await close() }
})

// ── POST /v1/workflows/:idOrSlug/execute ──────────────────────────────────────
test("POST /v1/workflows/:idOrSlug/execute - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/${ID}/execute`, j({ payload: {} }))).status, 404) } finally { await close() }
})

test("POST /v1/workflows/:idOrSlug/execute - success → 200", async () => {
  reset()
  db.workflows.push(makeWorkflow({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/${ID}/execute`, j({ payload: { k: "v" } }))
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string }
    assert.equal(body.status, "succeeded")
  } finally { await close() }
})

test("POST /v1/workflows/:idOrSlug/execute - failed status → 500", async () => {
  reset()
  db.workflows.push(makeWorkflow({ id: ID }))
  db.executeStatus = "failed"
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/${ID}/execute`, j({}))).status, 500) } finally { await close() }
})

test("POST /v1/workflows/:idOrSlug/execute - executor throws → 500", async () => {
  reset()
  db.workflows.push(makeWorkflow({ id: ID }))
  db.executeThrow = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/${ID}/execute`, j({}))).status, 500) } finally { await close() }
})

// ── GET /v1/workflows/runs/:runId ─────────────────────────────────────────────
test("GET /v1/workflows/runs/:runId - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${BAD}`)).status, 400) } finally { await close() }
})

test("GET /v1/workflows/runs/:runId - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${RUN}`)).status, 404) } finally { await close() }
})

test("GET /v1/workflows/runs/:runId - success with node rows", async () => {
  reset()
  db.runs.push({ id: RUN, workflow_id: ID, status: "succeeded", started_at: "2026-05-02T00:00:00Z", completed_at: null })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/runs/${RUN}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { run: { id: string }; nodes: unknown[] }
    assert.equal(body.run.id, RUN)
    assert.ok(Array.isArray(body.nodes))
  } finally { await close() }
})

test("GET /v1/workflows/runs/:runId - db error → 500", async () => {
  reset()
  db.runs.push({ id: RUN, workflow_id: ID, status: "succeeded", started_at: "2026-05-02T00:00:00Z", completed_at: null })
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${RUN}`)).status, 500) } finally { await close() }
})

// ── GET /v1/workflows/runs/:runId/checkpoints ─────────────────────────────────
test("GET /v1/workflows/runs/:runId/checkpoints - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${BAD}/checkpoints`)).status, 400) } finally { await close() }
})

test("GET /v1/workflows/runs/:runId/checkpoints - run not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/checkpoints`)).status, 404) } finally { await close() }
})

test("GET /v1/workflows/runs/:runId/checkpoints - success → 200", async () => {
  reset()
  db.runs.push({ id: RUN, workflow_id: ID, status: "paused", started_at: "2026-05-02T00:00:00Z", completed_at: null })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/checkpoints`)
    assert.equal(res.status, 200)
    const body = await res.json() as { checkpoints: unknown[] }
    assert.ok(Array.isArray(body.checkpoints))
  } finally { await close() }
})

test("GET /v1/workflows/runs/:runId/checkpoints - db error → 500", async () => {
  reset()
  db.runs.push({ id: RUN, workflow_id: ID, status: "paused", started_at: "2026-05-02T00:00:00Z", completed_at: null })
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/checkpoints`)).status, 500) } finally { await close() }
})

// ── POST .../checkpoints/:checkpointNodeId/resume ─────────────────────────────
test("POST resume - invalid run uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${BAD}/checkpoints/cp-1/resume`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST resume - success → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/checkpoints/cp-1/resume`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { status: string }
    assert.equal(body.status, "succeeded")
  } finally { await close() }
})

test("POST resume - failed status → 500", async () => {
  reset()
  db.resumeOutcome = "failed"
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/checkpoints/cp-1/resume`, { method: "POST" })).status, 500) } finally { await close() }
})

test("POST resume - ResumeError not_found → 404", async () => {
  reset()
  db.resumeOutcome = "not_found"
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/checkpoints/cp-1/resume`, { method: "POST" })).status, 404) } finally { await close() }
})

test("POST resume - ResumeError conflict → 409", async () => {
  reset()
  db.resumeOutcome = "conflict"
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/checkpoints/cp-1/resume`, { method: "POST" })).status, 409) } finally { await close() }
})

test("POST resume - generic error → 500", async () => {
  reset()
  db.resumeOutcome = "throw"
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/checkpoints/cp-1/resume`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── POST .../instances/:instanceId/retry ──────────────────────────────────────
test("POST retry - invalid run uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${BAD}/instances/${ID2}/retry`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST retry - invalid instance uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/instances/${BAD}/retry`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST retry - success → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/instances/${ID2}/retry`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { instance: { id: string }; groupOutput: unknown[] }
    assert.equal(body.instance.id, ID2)
  } finally { await close() }
})

test("POST retry - RetryError not_found → 404", async () => {
  reset()
  db.retryOutcome = "not_found"
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/instances/${ID2}/retry`, { method: "POST" })).status, 404) } finally { await close() }
})

test("POST retry - RetryError conflict → 409", async () => {
  reset()
  db.retryOutcome = "conflict"
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/instances/${ID2}/retry`, { method: "POST" })).status, 409) } finally { await close() }
})

test("POST retry - generic error → 500", async () => {
  reset()
  db.retryOutcome = "throw"
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/instances/${ID2}/retry`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── GET /v1/workflows/runs/:runId/instances ───────────────────────────────────
test("GET .../runs/:runId/instances - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${BAD}/instances`)).status, 400) } finally { await close() }
})

test("GET .../runs/:runId/instances - run not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/instances`)).status, 404) } finally { await close() }
})

test("GET .../runs/:runId/instances - success → 200", async () => {
  reset()
  db.runs.push({ id: RUN, workflow_id: ID, status: "running", started_at: "2026-05-02T00:00:00Z", completed_at: null })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/instances`)
    assert.equal(res.status, 200)
    const body = await res.json() as { instances: unknown[] }
    assert.ok(Array.isArray(body.instances))
  } finally { await close() }
})

test("GET .../runs/:runId/instances - db error → 500", async () => {
  reset()
  db.runs.push({ id: RUN, workflow_id: ID, status: "running", started_at: "2026-05-02T00:00:00Z", completed_at: null })
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/runs/${RUN}/instances`)).status, 500) } finally { await close() }
})

// ── GET /v1/workflows/:idOrSlug/runs ──────────────────────────────────────────
test("GET /v1/workflows/:idOrSlug/runs - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/${ID}/runs`)).status, 404) } finally { await close() }
})

test("GET /v1/workflows/:idOrSlug/runs - success → 200", async () => {
  reset()
  db.workflows.push(makeWorkflow({ id: ID }))
  db.runs.push({ id: RUN, workflow_id: ID, status: "succeeded", started_at: "2026-05-02T00:00:00Z", completed_at: "2026-05-02T00:01:00Z" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/${ID}/runs`)
    assert.equal(res.status, 200)
    const body = await res.json() as { runs: unknown[] }
    assert.equal(body.runs.length, 1)
  } finally { await close() }
})

test("GET /v1/workflows/:idOrSlug/runs - db error → 500", async () => {
  reset()
  db.workflows.push(makeWorkflow({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/${ID}/runs`)).status, 500) } finally { await close() }
})

// ── POST /v1/workflows/sandbox/sweep ──────────────────────────────────────────
test("POST /v1/workflows/sandbox/sweep - success → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/workflows/sandbox/sweep`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { swept: unknown[]; totalBytesFreed: number }
    assert.ok(Array.isArray(body.swept))
  } finally { await close() }
})

test("POST /v1/workflows/sandbox/sweep - error → 500", async () => {
  reset()
  db.sweepThrow = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/workflows/sandbox/sweep`, { method: "POST" })).status, 500) } finally { await close() }
})
