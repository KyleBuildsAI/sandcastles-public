/**
 * Lifecycle + Trust route integration tests (Chapter 30 / Step 6).
 *
 * Harness: mounts each Express Router on a bare in-process app, hits
 * it with the Node native `fetch` against a localhost listener. No
 * supertest dep introduced (codebase has none). The app is closed at
 * the end of each suite via httpServer.close().
 *
 * Mocks db, websocket, logger, the Clarification Engine, and the
 * Plan Card module so this file exercises the ROUTE plumbing only -
 * the engine modules are covered by their own dedicated suites.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

// ── Shared in-memory DB ────────────────────────────────────────────────────
interface PlanCardRow {
  id: string; task_id: string; summary: string; steps: unknown[];
  estimated_cost_min: string; estimated_cost_max: string;
  estimated_duration_seconds_min: number; estimated_duration_seconds_max: number;
  external_resources: unknown; sensitive_operations: unknown;
  output_format: string; status: string; approved_at: string | null;
  created_at: string; updated_at: string;
}
interface RoundRow {
  id: string; task_id: string; round_number: number;
  questions: Array<{ id: string; question: string; options: unknown; answer: string | null }>;
}
interface TrustRuleRow {
  id: string; scope: string; dimension: string; pattern: string; effect: string;
  task_id: string | null; project_id: string | null;
  created_at: string; revoked_at: string | null; created_by_event_id: string | null;
}

const dbState = {
  tasks: [] as Array<{ id: string; input_message: string; project_id: string | null; lifecycle_phase: string }>,
  rounds: [] as RoundRow[],
  planCards: [] as PlanCardRow[],
  trustRules: [] as TrustRuleRow[],
  audit: [] as Array<{ id: string; event_type: string; rule_id: string | null; task_id: string | null; pattern: string; triggered_by: string; created_at: string }>,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string, params?: unknown[]) => {
      // ── clarification_rounds reads ───────────────────────────────
      if (sql.includes("FROM clarification_rounds") && sql.includes("WHERE id = $1") && sql.includes("task_id, round_number, questions")) {
        const [id] = (params ?? []) as [string]
        const row = dbState.rounds.find((r) => r.id === id)
        return { rows: row ? [row] : [] }
      }
      if (sql.startsWith("SELECT id FROM clarification_rounds")) {
        const [taskId, roundNumber] = (params ?? []) as [string, number]
        const row = dbState.rounds.find((r) => r.task_id === taskId && r.round_number === roundNumber)
        return { rows: row ? [{ id: row.id }] : [] }
      }
      if (sql.startsWith("UPDATE clarification_rounds")) {
        const [questions, id] = (params ?? []) as [string, string]
        const row = dbState.rounds.find((r) => r.id === id)
        if (row) row.questions = JSON.parse(questions)
        return { rows: [] }
      }
      // ── tasks reads ──────────────────────────────────────────────
      if (sql.includes("FROM tasks WHERE id = $1") && sql.includes("input_message, project_id")) {
        const [id] = (params ?? []) as [string]
        const t = dbState.tasks.find((x) => x.id === id)
        return { rows: t ? [t] : [] }
      }
      // setTaskPhase dual-column UPDATE
      if (sql.startsWith("UPDATE tasks SET lifecycle_phase = $1, status = $2")) {
        const [phase, , id] = (params ?? []) as [string, string, string]
        const t = dbState.tasks.find((x) => x.id === id)
        if (t) t.lifecycle_phase = phase
        return { rows: [], rowCount: t ? 1 : 0 }
      }
      // setTaskPhase pre-broadcast SELECT
      if (sql.startsWith("SELECT lifecycle_phase FROM tasks")) {
        const [id] = (params ?? []) as [string]
        const t = dbState.tasks.find((x) => x.id === id)
        return { rows: t ? [{ lifecycle_phase: t.lifecycle_phase }] : [] }
      }
      if (sql.startsWith("UPDATE tasks SET lifecycle_phase")) {
        const [, id] = (params ?? []) as [string, string]
        const t = dbState.tasks.find((x) => x.id === id)
        if (t) t.lifecycle_phase = "plan"
        return { rows: [], rowCount: 1 }
      }
      // ── plan_cards reads ─────────────────────────────────────────
      if (sql.includes("FROM plan_cards") && sql.includes("WHERE task_id = $1") && sql.includes("ORDER BY created_at DESC")) {
        const [taskId] = (params ?? []) as [string]
        return { rows: dbState.planCards.filter((c) => c.task_id === taskId).sort((a, b) => b.created_at.localeCompare(a.created_at)) }
      }
      // ── trust_rules reads ────────────────────────────────────────
      if (sql.includes("FROM trust_rules") && !sql.startsWith("UPDATE") && !sql.startsWith("INSERT")) {
        return { rows: dbState.trustRules.filter((r) => r.revoked_at === null) }
      }
      // ── trust_rules INSERT ───────────────────────────────────────
      if (sql.startsWith("INSERT INTO trust_rules")) {
        const [scope, dimension, pattern, effect, task_id, project_id] = (params ?? []) as [string, string, string, string, string | null, string | null]
        const row: TrustRuleRow = {
          id: `rule-${dbState.trustRules.length + 1}`, scope, dimension, pattern, effect,
          task_id, project_id, created_at: new Date().toISOString(),
          revoked_at: null, created_by_event_id: null,
        }
        dbState.trustRules.push(row)
        return { rows: [row] }
      }
      // ── trust_rules manual revoke ────────────────────────────────
      if (sql.startsWith("UPDATE trust_rules") && sql.includes("WHERE id = $1")) {
        const [id] = (params ?? []) as [string]
        const r = dbState.trustRules.find((x) => x.id === id && x.revoked_at === null)
        if (!r) return { rows: [] }
        r.revoked_at = new Date().toISOString()
        return { rows: [{ pattern: r.pattern }] }
      }
      // ── trust_audit_log reads ────────────────────────────────────
      if (sql.includes("FROM trust_audit_log")) {
        return { rows: dbState.audit }
      }
      // ── trust_audit_log insert ───────────────────────────────────
      if (sql.startsWith("INSERT INTO trust_audit_log")) {
        const [event_type, rule_id, task_id, pattern, triggered_by] = (params ?? []) as [string, string | null, string | null, string, string]
        dbState.audit.push({
          id: `audit-${dbState.audit.length + 1}`, event_type, rule_id, task_id, pattern, triggered_by,
          created_at: new Date().toISOString(),
        })
        return { rows: [] }
      }
      return { rows: [] }
    },
    pool: { end: async () => {} },
  },
})

const wsEvents: Array<{ type: string; data: unknown; task_id: string }> = []
mock.module("../lib/websocket.js", {
  namedExports: {
    broadcastEvent: (e: { type: string; data: unknown; task_id: string }) => {
      wsEvents.push({ type: e.type, data: e.data, task_id: e.task_id })
    },
    initWebSocket: () => null,
  },
})

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
})

// Mock the Clarification Engine - let the route layer drive whether
// we proceed-to-plan or get a follow-up round.
let nextClarificationResult: {
  confidence: number;
  ambiguities: string[];
  questions: Array<{ id: string; text: string; options: null }> | null;
  shouldProceedToPlan: boolean;
  bestEffortLowConfidence?: boolean;
  roundNumber: number;
} = { confidence: 0.9, ambiguities: [], questions: null, shouldProceedToPlan: true, roundNumber: 1 }

mock.module("../lib/orchestrator/clarification.js", {
  namedExports: {
    runClarificationPass: async () => nextClarificationResult,
  },
})

// Mock the Plan Card module - return a synthetic resolved card.
mock.module("../lib/orchestrator/plan-card.js", {
  namedExports: {
    resolvePlanCard: async (taskId: string, planCardId: string, response: { action: string }) => {
      const c = dbState.planCards.find((x) => x.id === planCardId)
      if (c) c.status = response.action === "approved" ? "approved"
                      : response.action === "rejected" ? "rejected"
                      : "superseded"
      return c
    },
  },
})

// ── Build app + listener (one per suite) ──────────────────────────────────
async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const lifecycle = (await import(`../routes/lifecycle.js?t=${Date.now()}-${Math.random()}`)).default
  const trust = (await import(`../routes/trust.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(lifecycle)
  app.use(trust)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((res) => { server.close(() => res()) }),
      })
    })
  })
}

function reset(): void {
  dbState.tasks.length = 0
  dbState.rounds.length = 0
  dbState.planCards.length = 0
  dbState.trustRules.length = 0
  dbState.audit.length = 0
  wsEvents.length = 0
}

// ── (a) Clarification answer: round 2 needed ──────────────────────────────
test("(a) POST /tasks/:id/clarification/answer - needs another round → emits clarification_questions_ready", async () => {
  reset()
  const taskId = "11111111-1111-4111-8111-111111111111"
  const roundId = "22222222-2222-4222-8222-222222222222"
  dbState.tasks.push({ id: taskId, input_message: "Test prompt", project_id: null, lifecycle_phase: "clarify" })
  dbState.rounds.push({
    id: roundId, task_id: taskId, round_number: 1,
    questions: [{ id: "q1", question: "Depth or breadth?", options: null, answer: null }],
  })
  // Round 2 record (so the route can look it up post-rerun).
  const round2Id = "33333333-3333-4333-8333-333333333333"
  dbState.rounds.push({
    id: round2Id, task_id: taskId, round_number: 2, questions: [],
  })
  nextClarificationResult = {
    confidence: 0.5, ambiguities: ["still vague"], questions: [{ id: "q2", text: "Refine more?", options: null }],
    shouldProceedToPlan: false, roundNumber: 2,
  }

  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${taskId}/clarification/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roundId, answers: [{ questionId: "q1", value: "deep" }] }),
    })
    assert.equal(res.status, 200)
    const body = await res.json() as { result: typeof nextClarificationResult }
    assert.equal(body.result.shouldProceedToPlan, false)

    // Round-1 question got the answer merged in
    const r1 = dbState.rounds.find((r) => r.id === roundId)!
    assert.equal(r1.questions[0].answer, "deep")

    // WS event fired
    const evt = wsEvents.find((e) => e.type === "clarification_questions_ready")
    assert.ok(evt, "clarification_questions_ready must fire")
    assert.equal(evt!.task_id, taskId)
    assert.equal((evt!.data as { roundId: string }).roundId, round2Id)
  } finally {
    await close()
  }
})

// ── (b) Clarification answer: proceeds to plan ────────────────────────────
test("(b) POST /tasks/:id/clarification/answer - proceeds to plan → task_phase_changed", async () => {
  reset()
  const taskId = "11111111-1111-4111-8111-111111111112"
  const roundId = "22222222-2222-4222-8222-222222222223"
  dbState.tasks.push({ id: taskId, input_message: "Clear prompt", project_id: null, lifecycle_phase: "clarify" })
  dbState.rounds.push({
    id: roundId, task_id: taskId, round_number: 1,
    questions: [{ id: "q1", question: "Depth?", options: null, answer: null }],
  })
  nextClarificationResult = {
    confidence: 0.85, ambiguities: [], questions: null,
    shouldProceedToPlan: true, roundNumber: 1,
  }

  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${taskId}/clarification/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roundId, answers: [{ questionId: "q1", value: "deep" }] }),
    })
    assert.equal(res.status, 200)
    assert.equal(dbState.tasks[0].lifecycle_phase, "plan")
    const evt = wsEvents.find((e) => e.type === "task_phase_changed")
    assert.ok(evt, "task_phase_changed must fire")
    assert.equal((evt!.data as { newPhase: string }).newPhase, "plan")
  } finally {
    await close()
  }
})

// ── (c) Clarification answer: validation 400 ──────────────────────────────
test("(c) POST /tasks/:id/clarification/answer - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/not-a-uuid/clarification/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ roundId: "x", answers: [] }),
    })
    assert.equal(res.status, 400)
  } finally {
    await close()
  }
})

// ── (d) GET /tasks/:id/plan-card returns most-recent + history ───────────
test("(d) GET /tasks/:id/plan-card returns the most-recent card plus full history", async () => {
  reset()
  const taskId = "44444444-4444-4444-8444-444444444444"
  dbState.planCards.push({
    id: "pc-1", task_id: taskId, summary: "Old", steps: [],
    estimated_cost_min: "0.01", estimated_cost_max: "0.05",
    estimated_duration_seconds_min: 30, estimated_duration_seconds_max: 90,
    external_resources: {}, sensitive_operations: [], output_format: "text",
    status: "superseded", approved_at: null,
    created_at: "2026-04-29T00:00:00Z", updated_at: "2026-04-29T00:00:00Z",
  })
  dbState.planCards.push({
    id: "pc-2", task_id: taskId, summary: "New", steps: [],
    estimated_cost_min: "0.02", estimated_cost_max: "0.06",
    estimated_duration_seconds_min: 45, estimated_duration_seconds_max: 120,
    external_resources: {}, sensitive_operations: [], output_format: "text",
    status: "pending_approval", approved_at: null,
    created_at: "2026-04-29T01:00:00Z", updated_at: "2026-04-29T01:00:00Z",
  })

  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${taskId}/plan-card`)
    assert.equal(res.status, 200)
    const body = await res.json() as { plan_card: { id: string }; history: Array<{ id: string }> }
    assert.equal(body.plan_card.id, "pc-2", "most recent is pc-2")
    assert.equal(body.history.length, 2)
  } finally {
    await close()
  }
})

// ── (e) POST /plan-card/respond approved → emits task_phase_changed → execute
test("(e) POST /tasks/:id/plan-card/respond approved → resolves + emits phase_changed=execute", async () => {
  reset()
  const taskId = "55555555-5555-4555-8555-555555555555"
  dbState.planCards.push({
    id: "pc-1", task_id: taskId, summary: "X", steps: [],
    estimated_cost_min: "0", estimated_cost_max: "0",
    estimated_duration_seconds_min: 1, estimated_duration_seconds_max: 1,
    external_resources: {}, sensitive_operations: [], output_format: "text",
    status: "pending_approval", approved_at: null,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
  })

  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${taskId}/plan-card/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "approved" }),
    })
    assert.equal(res.status, 200)
    assert.equal(dbState.planCards[0].status, "approved")
    const evt = wsEvents.find((e) => e.type === "task_phase_changed")
    assert.ok(evt)
    assert.equal((evt!.data as { newPhase: string }).newPhase, "execute")
  } finally {
    await close()
  }
})

// ── (f) POST /plan-card/respond - validation 400 ─────────────────────────
test("(f) POST /tasks/:id/plan-card/respond - invalid action → 400", async () => {
  reset()
  const taskId = "66666666-6666-4666-8666-666666666666"
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/tasks/${taskId}/plan-card/respond`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "blow-up-the-server" }),
    })
    assert.equal(res.status, 400)
  } finally {
    await close()
  }
})

// ── (g) Trust GET /trust/rules ───────────────────────────────────────────
test("(g) GET /v1/trust/rules - returns active rules", async () => {
  reset()
  dbState.trustRules.push({
    id: "rule-1", scope: "always", dimension: "tool", pattern: "Bash", effect: "allow",
    task_id: null, project_id: null, created_at: new Date().toISOString(),
    revoked_at: null, created_by_event_id: null,
  })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/trust/rules?active_only=true`)
    assert.equal(res.status, 200)
    const body = await res.json() as { rules: Array<{ pattern: string }> }
    assert.equal(body.rules.length, 1)
    assert.equal(body.rules[0].pattern, "Bash")
  } finally {
    await close()
  }
})

// ── (h) Trust POST /trust/rules ──────────────────────────────────────────
test("(h) POST /v1/trust/rules - creates a rule via recordTrustGrant + audits grant", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/trust/rules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scope: "always", dimension: "tool", pattern: "web_fetch", effect: "allow",
      }),
    })
    assert.equal(res.status, 201)
    const body = await res.json() as { rule: { id: string; pattern: string } }
    assert.equal(body.rule.pattern, "web_fetch")
    assert.equal(dbState.trustRules.length, 1)
    assert.ok(dbState.audit.some((a) => a.event_type === "grant"), "grant audit entry must fire")
  } finally {
    await close()
  }
})

// ── (i) Trust POST /trust/rules - validation ─────────────────────────────
test("(i) POST /v1/trust/rules - invalid scope → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/trust/rules`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "always-and-forever", dimension: "tool", pattern: "x", effect: "allow" }),
    })
    assert.equal(res.status, 400)
  } finally {
    await close()
  }
})

// ── (j) Trust DELETE /trust/rules/:id ────────────────────────────────────
test("(j) DELETE /v1/trust/rules/:id - revokes + audits", async () => {
  reset()
  const ruleId = "77777777-7777-4777-8777-777777777777"
  dbState.trustRules.push({
    id: ruleId, scope: "always", dimension: "tool", pattern: "web_fetch", effect: "allow",
    task_id: null, project_id: null, created_at: new Date().toISOString(),
    revoked_at: null, created_by_event_id: null,
  })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/trust/rules/${ruleId}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    assert.ok(dbState.trustRules[0].revoked_at !== null)
    assert.ok(dbState.audit.some((a) => a.event_type === "revoke"))
  } finally {
    await close()
  }
})

// ── (k) Trust GET /trust/audit-log ───────────────────────────────────────
test("(k) GET /v1/trust/audit-log - returns recent entries", async () => {
  reset()
  dbState.audit.push(
    { id: "a1", event_type: "grant", rule_id: "r1", task_id: null, pattern: "x", triggered_by: "test", created_at: "2026-04-29T00:00:00Z" },
    { id: "a2", event_type: "use",   rule_id: "r1", task_id: null, pattern: "x", triggered_by: "test", created_at: "2026-04-29T01:00:00Z" },
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/trust/audit-log?limit=10`)
    assert.equal(res.status, 200)
    const body = await res.json() as { entries: Array<{ event_type: string }> }
    assert.equal(body.entries.length, 2)
  } finally {
    await close()
  }
})
