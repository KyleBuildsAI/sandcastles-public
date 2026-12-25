/**
 * Plan Card unit tests (Chapter 30 / Step 4).
 *
 * Covers the four scenarios the Builder Prompt requires:
 *   (a) cost estimate boundaries (min/max bracket the cheapest/most-
 *       expensive enabled cloud model)
 *   (b) Tier 3 hard-limit detection across all six §A.3 categories
 *   (c) edit-loop convergence (edited supersedes old card,
 *       lifecycle returns to 'plan' for the regenerate)
 *   (d) rejection cleanup (status='rejected', task lifecycle =
 *       'cancelled')
 *
 * Mocks db, orchestrator.generatePlan(), websocket, and logger.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import type { ExecutionPlan, SubtaskPlan } from "../types/index.js"

// ── DB mock ───────────────────────────────────────────────────────────────
interface PlanCardRow {
  id: string; task_id: string; summary: string; steps: unknown;
  estimated_cost_min: number; estimated_cost_max: number;
  estimated_duration_seconds_min: number; estimated_duration_seconds_max: number;
  external_resources: unknown; sensitive_operations: unknown;
  output_format: string; status: string;
}

const dbState = {
  models: [
    { name: "claude-haiku",  tier: "fast",     input_cost_per_million: "0.80", output_cost_per_million: "4.00" },
    { name: "claude-sonnet", tier: "balanced", input_cost_per_million: "3.00", output_cost_per_million: "15.00" },
    { name: "claude-opus",   tier: "frontier", input_cost_per_million: "15.00", output_cost_per_million: "75.00" },
    // Local rows are intentionally excluded from cost bracketing.
    { name: "local-qwen",    tier: "fast",     input_cost_per_million: "0", output_cost_per_million: "0" },
  ],
  planCards: [] as PlanCardRow[],
  tasks: [{ id: "task-aaa", lifecycle_phase: "intake", status: "received", plan_card_id: null as string | null }],
}

let nextPlanCardId = 1

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string, params?: unknown[]) => {
      if (sql.includes("FROM model_registry")) return { rows: dbState.models }
      if (sql.includes("FROM assistants")) return { rows: [
        { id: "a1", slug: "researcher", name: "Researcher", description: "", model: "claude-sonnet", system_prompt: "", tools: [], temperature: 0.5, max_tokens: 8192, is_default: true, enabled: true, routing_tier: "balanced" },
      ] }
      if (sql.includes("FROM tasks t") && sql.includes("LEFT JOIN subtasks")) {
        // History query for duration estimate - return empty so heuristic kicks in.
        return { rows: [] }
      }
      if (sql.startsWith("INSERT INTO plan_cards")) {
        const [task_id, summary, steps, cmin, cmax, dmin, dmax, ext, sens, fmt] =
          (params ?? []) as [string, string, string, number, number, number, number, string, string, string]
        const id = `pc-${nextPlanCardId++}`
        dbState.planCards.push({
          id, task_id, summary,
          steps: JSON.parse(steps),
          estimated_cost_min: cmin, estimated_cost_max: cmax,
          estimated_duration_seconds_min: dmin, estimated_duration_seconds_max: dmax,
          external_resources: JSON.parse(ext), sensitive_operations: JSON.parse(sens),
          output_format: fmt, status: "pending_approval",
        })
        return { rows: [{ id }] }
      }
      if (sql.startsWith("UPDATE tasks") && sql.includes("plan_card_id = $1")) {
        const [pid, taskId] = (params ?? []) as [string, string]
        const t = dbState.tasks.find((x) => x.id === taskId); if (t) { t.plan_card_id = pid; t.lifecycle_phase = "plan"; t.status = "awaiting_input" }
        return { rows: [], rowCount: 1 }
      }
      // setTaskPhase-issued dual-column UPDATE: lifecycle_phase + status
      if (sql.startsWith("UPDATE tasks SET lifecycle_phase = $1, status = $2")) {
        const [phase, status, taskId] = (params ?? []) as [string, string, string]
        const t = dbState.tasks.find((x) => x.id === taskId); if (t) { t.lifecycle_phase = phase; t.status = status }
        return { rows: [], rowCount: t ? 1 : 0 }
      }
      // setTaskPhase-issued single-column UPDATE (deliver phase)
      if (sql.startsWith("UPDATE tasks SET lifecycle_phase = $1 WHERE id")) {
        const [phase, taskId] = (params ?? []) as [string, string]
        const t = dbState.tasks.find((x) => x.id === taskId); if (t) t.lifecycle_phase = phase
        return { rows: [], rowCount: t ? 1 : 0 }
      }
      // SELECT lifecycle_phase from setTaskPhase's pre-broadcast read
      if (sql.startsWith("SELECT lifecycle_phase FROM tasks")) {
        const [taskId] = (params ?? []) as [string]
        const t = dbState.tasks.find((x) => x.id === taskId)
        return { rows: t ? [{ lifecycle_phase: t.lifecycle_phase }] : [] }
      }
      if (sql.startsWith("UPDATE tasks") && sql.includes("plan_card_id = NULL")) {
        const [taskId, phase] = (params ?? []) as [string, string]
        const t = dbState.tasks.find((x) => x.id === taskId); if (t) { t.plan_card_id = null; t.lifecycle_phase = phase }
        return { rows: [], rowCount: 1 }
      }
      if (sql.startsWith("UPDATE plan_cards")) {
        const m = sql.match(/status = '([a-z_]+)'/)
        const [pid] = (params ?? []) as [string]
        const card = dbState.planCards.find((c) => c.id === pid)
        if (card && m) card.status = m[1]
        return { rows: [] }
      }
      if (sql.startsWith("SELECT id, task_id, summary, steps")) {
        const [pid] = (params ?? []) as [string]
        const card = dbState.planCards.find((c) => c.id === pid)
        return { rows: card ? [card] : [] }
      }
      return { rows: [] }
    },
    pool: { end: async () => {} },
  },
})

// ── Orchestrator mock ─────────────────────────────────────────────────────
let mockedPlan: ExecutionPlan = { reasoning: "default reasoning", subtasks: [] }
mock.module("../lib/orchestrator.js", {
  namedExports: {
    generatePlan: async () => mockedPlan,
  },
})

// ── Websocket mock ────────────────────────────────────────────────────────
const wsEvents: Array<{ type: string; data: unknown }> = []
mock.module("../lib/websocket.js", {
  namedExports: {
    broadcastEvent: (event: { type: string; data: unknown }) => { wsEvents.push({ type: event.type, data: event.data }) },
    initWebSocket: () => null,
  },
})

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
})

async function freshPlanCard(): Promise<typeof import("../lib/orchestrator/plan-card.js")> {
  return import(`../lib/orchestrator/plan-card.js?t=${Date.now()}-${Math.random()}`)
}

function makeStep(key: string, description: string, opts?: Partial<SubtaskPlan>): SubtaskPlan {
  return {
    key, description, assistant: "researcher", depends_on: [],
    approval: opts?.approval ?? null, ...opts,
  }
}

function reset(): void {
  dbState.planCards.length = 0
  dbState.tasks.forEach((t) => { t.lifecycle_phase = "intake"; t.status = "received"; t.plan_card_id = null })
  wsEvents.length = 0
  nextPlanCardId = 1
  mockedPlan = { reasoning: "default reasoning", subtasks: [] }
}

// ── (a) Cost estimate boundaries ──────────────────────────────────────────
test("(a) cost estimate brackets cheapest and most-expensive enabled cloud model", async () => {
  reset()
  mockedPlan = {
    reasoning: "Three-step research",
    subtasks: [
      makeStep("s1", "Search arxiv for papers"),
      makeStep("s2", "Summarize top 5", { depends_on: ["s1"] }),
      makeStep("s3", "Compile final brief", { depends_on: ["s2"] }),
    ],
  }
  const { buildPlanCard } = await freshPlanCard()
  const card = await buildPlanCard(
    { prompt: "Research neural net optimizers", taskId: "task-aaa" },
    { confidence: 0.9 },
  )
  // Per-step bracket: haiku ($0.80in/$4.00out × 1500/800 tokens) vs
  //                   opus  ($15.00/$75.00 × 1500/800 tokens).
  // Min step:  (1500 * 0.80 + 800 * 4.00) / 1e6 = $0.0044
  // Max step:  (1500 * 15.0 + 800 * 75.0) / 1e6 = $0.0825
  // 3 steps × those => totals.
  const expectedMin = 3 * ((1500 * 0.80 + 800 * 4.00) / 1_000_000)
  const expectedMax = 3 * ((1500 * 15.0 + 800 * 75.0) / 1_000_000)
  assert.ok(Math.abs(card.estimated_cost_min - expectedMin) < 1e-9, `expected min ≈ ${expectedMin}, got ${card.estimated_cost_min}`)
  assert.ok(Math.abs(card.estimated_cost_max - expectedMax) < 1e-9, `expected max ≈ ${expectedMax}, got ${card.estimated_cost_max}`)
  assert.ok(card.estimated_cost_min < card.estimated_cost_max)
  // Local-tier rows must NOT collapse the min to $0.
  assert.ok(card.estimated_cost_min > 0, "local rows must be excluded from the min bracket")
})

// ── (b) Tier 3 hard-limit detection across all six §A.3 categories ────────
test("(b) all six Tier 3 hard-limit categories are detected", async () => {
  reset()
  const { _testing } = await freshPlanCard()
  const cases: Array<{ desc: string; cat: string }> = [
    { desc: "Pay $40 to Stripe for the new subscription",       cat: "money" },
    { desc: "Delete the old archive folder under /var/backups", cat: "deletion" },
    { desc: "Send an email to the customer summarizing changes", cat: "messaging" },
    { desc: "Publish the changelog to the company blog",         cat: "publishing" },
    { desc: "Restart the production API container after deploy", cat: "production" },
    { desc: "Edit /etc/nginx/sites-enabled/default to add SSL",  cat: "system_config" },
  ]
  for (const c of cases) {
    const hits = _testing.detectHardLimits(makeStep("k", c.desc))
    assert.ok(
      hits.some((h) => h.tier === 3 && h.category === c.cat),
      `expected category=${c.cat} for "${c.desc}", got ${JSON.stringify(hits)}`,
    )
  }
})

// ── (b.2) Planner-emitted approval.tier=3 is honored even if pattern misses
test("(b.2) planner-emitted approval.tier=3 is honored even when no pattern matches", async () => {
  reset()
  const { _testing } = await freshPlanCard()
  const benign = makeStep("k", "Run a totally innocuous step", {
    approval: { tier: 3, category: "planner_flagged_custom", reason: "planner said so" },
  })
  const hits = _testing.detectHardLimits(benign)
  assert.ok(hits.length >= 1, "planner-flagged Tier 3 must surface")
  assert.equal(hits[0].tier, 3)
})

// ── (b.3) Sensitive ops percolate up into the persisted Plan Card ─────────
test("(b.3) sensitive operations percolate into the persisted Plan Card", async () => {
  reset()
  mockedPlan = {
    reasoning: "Risky multi-step",
    subtasks: [
      makeStep("s1", "Read the customer record from Postgres"),
      makeStep("s2", "Send an email to the customer with the result", { depends_on: ["s1"] }),
    ],
  }
  const { buildPlanCard } = await freshPlanCard()
  const card = await buildPlanCard(
    { prompt: "Risky two-step", taskId: "task-aaa" },
    { confidence: 0.9 },
  )
  assert.ok(card.sensitive_operations.length > 0, "messaging step must produce a sensitive op")
  assert.ok(card.sensitive_operations.some((o) => o.tier === 3))
  assert.ok(card.sensitive_operations.some((o) => o.category === "messaging"))
})

// ── (c) Edit-loop convergence ─────────────────────────────────────────────
test("(c) edited response supersedes old card and returns task to plan phase", async () => {
  reset()
  mockedPlan = {
    reasoning: "Initial plan",
    subtasks: [makeStep("s1", "Initial step")],
  }
  const { buildPlanCard, presentPlanCard, resolvePlanCard } = await freshPlanCard()
  const card = await buildPlanCard(
    { prompt: "Edit-loop test", taskId: "task-aaa" },
    { confidence: 0.9 },
  )
  await presentPlanCard("task-aaa", card)
  assert.equal(dbState.tasks[0].lifecycle_phase, "plan")
  assert.equal(dbState.tasks[0].status, "awaiting_input")
  assert.equal(dbState.tasks[0].plan_card_id, card.id)

  // User edits - old card is superseded, lifecycle returns to 'plan'
  // for the regenerate. plan_card_id is unlinked so the next
  // buildPlanCard call gets a fresh row.
  await resolvePlanCard("task-aaa", card.id, {
    action: "edited",
    edits: [{ target: "s1", change: "Use a different source" }],
  })
  const stored = dbState.planCards.find((c) => c.id === card.id)
  assert.equal(stored?.status, "superseded", "edited cards become superseded")
  assert.equal(dbState.tasks[0].lifecycle_phase, "plan", "task lifecycle returns to 'plan' on edit (re-gen pending)")
  assert.equal(dbState.tasks[0].plan_card_id, null, "plan_card_id unlinked so a fresh card can be inserted")

  // Convergence: a SECOND buildPlanCard run inserts a fresh row with a
  // distinct id, leaving the superseded one in place for audit.
  mockedPlan = {
    reasoning: "Refined plan after user edit",
    subtasks: [makeStep("s1", "Refined step using a different source")],
  }
  const card2 = await buildPlanCard(
    { prompt: "Edit-loop test (round 2)", taskId: "task-aaa" },
    { confidence: 0.9 },
  )
  assert.notEqual(card2.id, card.id, "regenerate must produce a distinct Plan Card row")
  assert.equal(dbState.planCards.length, 2)
  assert.equal(dbState.planCards[0].status, "superseded")
  assert.equal(dbState.planCards[1].status, "pending_approval")
})

// ── (d) Rejection cleanup ────────────────────────────────────────────────
test("(d) rejected response cleans up: card status='rejected', task='cancelled'", async () => {
  reset()
  mockedPlan = {
    reasoning: "Plan to reject",
    subtasks: [makeStep("s1", "Doomed step")],
  }
  const { buildPlanCard, presentPlanCard, resolvePlanCard } = await freshPlanCard()
  const card = await buildPlanCard(
    { prompt: "Rejection test", taskId: "task-aaa" },
    { confidence: 0.9 },
  )
  await presentPlanCard("task-aaa", card)
  await resolvePlanCard("task-aaa", card.id, { action: "rejected" })

  const stored = dbState.planCards.find((c) => c.id === card.id)
  assert.equal(stored?.status, "rejected")
  assert.equal(dbState.tasks[0].lifecycle_phase, "cancelled")
  assert.equal(dbState.tasks[0].status, "cancelled")
})

// ── Bonus: WS event emission shape ────────────────────────────────────────
test("(e) presentPlanCard broadcasts plan_card_ready with the expected payload", async () => {
  reset()
  mockedPlan = {
    reasoning: "WS event test",
    subtasks: [makeStep("s1", "Do a thing")],
  }
  const { buildPlanCard, presentPlanCard } = await freshPlanCard()
  const card = await buildPlanCard(
    { prompt: "WS test", taskId: "task-aaa" },
    { confidence: 0.9 },
  )
  await presentPlanCard("task-aaa", card)
  const ev = wsEvents.find((e) => e.type === "plan_card_ready")
  assert.ok(ev, "plan_card_ready WS event must fire on presentPlanCard")
  const payload = (ev!.data as { planCard: Record<string, unknown> }).planCard
  assert.equal(typeof payload.id, "string")
  assert.equal(typeof payload.summary, "string")
  assert.ok(Array.isArray(payload.steps))
  assert.equal(typeof payload.estimated_cost_min, "number")
})

// ── Bonus: approved path advances task to execute phase ──────────────────
test("(f) approved response advances task lifecycle to execute", async () => {
  reset()
  mockedPlan = {
    reasoning: "Approved-path test",
    subtasks: [makeStep("s1", "Step")],
  }
  const { buildPlanCard, presentPlanCard, resolvePlanCard } = await freshPlanCard()
  const card = await buildPlanCard(
    { prompt: "Approved path", taskId: "task-aaa" },
    { confidence: 0.9 },
  )
  await presentPlanCard("task-aaa", card)
  await resolvePlanCard("task-aaa", card.id, { action: "approved" })
  assert.equal(dbState.tasks[0].lifecycle_phase, "execute")
  assert.equal(dbState.tasks[0].status, "executing")
  const stored = dbState.planCards.find((c) => c.id === card.id)
  assert.equal(stored?.status, "approved")
})
