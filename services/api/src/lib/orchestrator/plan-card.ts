/**
 * Chapter 30 - Plan Card generator (Phase 2/3).
 *
 * Wraps the EXISTING Opus-tier planner at orchestrator.generatePlan().
 * Does not re-architect the planner. Adds:
 *   - cost min/max estimates (sum of per-step model rates × token guesses)
 *   - duration min/max (median-of-last-50 similar tasks; heuristic fallback)
 *   - Tier 3 hard-limit detection across the six §A.3 categories
 *   - persistence to plan_cards with status='pending_approval'
 *   - blocking resume pattern that mirrors worker.ts:161-164 (the
 *     existing approval-tier flow): set lifecycle_phase='plan' AND
 *     status='awaiting_input', broadcast plan_card_ready, BullMQ
 *     worker exits cleanly. POST /tasks/:id/plan-card/respond (Step 6)
 *     resumes by calling resolvePlanCard().
 *
 * On user-initiated 'edited', regeneratePlanCard() supersedes the old
 * card (sets status='superseded') and inserts a fresh pending row.
 */
import { generatePlan } from "../orchestrator.js"
import { query } from "../db.js"
import { broadcastEvent } from "../websocket.js"
import { logEvent } from "../observability/logger.js"
import type { AssistantListItem, ExecutionPlan, SubtaskPlan } from "../../types/index.js"
import { HARD_LIMIT_PATTERNS } from "../security/hard-limits.js"
import { setTaskPhase } from "../lifecycle.js"

// ── Public types ───────────────────────────────────────────────────────────

export interface PlanCardStep {
  id: string
  description: string
  agent_type: string
  depends_on: string[]
  estimated_cost_min: number
  estimated_cost_max: number
}

export interface SensitiveOperation {
  operation: string
  tier: 1 | 2 | 3
  category: string
}

export interface PlanCard {
  id: string
  task_id: string
  summary: string
  steps: PlanCardStep[]
  estimated_cost_min: number
  estimated_cost_max: number
  estimated_duration_seconds_min: number
  estimated_duration_seconds_max: number
  external_resources: { domains: string[]; tools: string[] }
  sensitive_operations: SensitiveOperation[]
  output_format: string
  status: "pending_approval" | "approved" | "edited" | "rejected" | "superseded"
  best_effort_low_confidence?: boolean
}

export interface ClarificationContext {
  confidence: number
  bestEffortLowConfidence?: boolean
  answers?: Array<{ question: string; answer: string }>
}

export interface NormalizedRequest {
  prompt: string
  taskId: string
  projectId?: string | null
  conversationHistory?: { role: string; content: string }[]
}

export interface PlanCardEdit {
  /** Step id to mutate, or "summary" to swap the headline. */
  target: string
  /** Free-text instruction the planner uses on the regenerate pass. */
  change: string
}

export interface PlanCardResponse {
  action: "approved" | "edited" | "restarted" | "rejected"
  edits?: PlanCardEdit[]
}

// ── Tier 3 hard-limit detection ────────────────────────────────────────────

// HARD_LIMIT_PATTERNS lives in lib/security/hard-limits.ts so a
// single change updates both this module and the trust-rules
// short-circuit in lockstep.

function detectHardLimits(step: SubtaskPlan): SensitiveOperation[] {
  const text = `${step.description} ${step.assistant ?? ""}`
  const hits: SensitiveOperation[] = []
  // The planner already emits an `approval.tier` field on each subtask
  // for known-sensitive ops. Honor that first - it's the canonical
  // signal - then layer pattern matching on top for cases the planner
  // missed.
  if (step.approval && step.approval.tier === 3) {
    hits.push({
      operation: step.description,
      tier: 3,
      category: step.approval.category ?? "planner_flagged",
    })
  }
  for (const { category, rx } of HARD_LIMIT_PATTERNS) {
    if (rx.test(text)) {
      hits.push({ operation: step.description, tier: 3, category })
    }
  }
  // Dedupe by category - many patterns can match the same step.
  const seen = new Set<string>()
  return hits.filter((h) => {
    const k = `${h.category}::${h.operation}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

// ── Cost estimate ──────────────────────────────────────────────────────────

interface ModelCostRow {
  name: string
  tier: string
  input_cost_per_million: number
  output_cost_per_million: number
}

let costCache: ModelCostRow[] = []
let costCacheRefreshed = 0
const COST_CACHE_TTL_MS = 5 * 60 * 1000

async function refreshCostCache(): Promise<void> {
  if (Date.now() - costCacheRefreshed < COST_CACHE_TTL_MS && costCache.length > 0) return
  const r = await query<ModelCostRow & { input_cost_per_million: string; output_cost_per_million: string }>(
    "SELECT name, tier, input_cost_per_million, output_cost_per_million FROM model_registry WHERE enabled = true",
  )
  costCache = r.rows.map((row) => ({
    name: row.name,
    tier: row.tier,
    input_cost_per_million: Number(row.input_cost_per_million),
    output_cost_per_million: Number(row.output_cost_per_million),
  }))
  costCacheRefreshed = Date.now()
}

/**
 * Per-step cost estimate. We don't know which assistant the step
 * resolves to until execution time, so we bracket: min uses the
 * cheapest enabled cloud model, max uses the most expensive non-local
 * model that's actually enabled. Local rows are excluded because
 * cost-bracketing them at $0/$0 would underestimate the user's actual
 * exposure if the workstation is offline.
 */
function estimateStepCost(): { min: number; max: number } {
  const cloud = costCache.filter((m) => m.input_cost_per_million > 0 || m.output_cost_per_million > 0)
  if (cloud.length === 0) return { min: 0, max: 0 }
  // Per-step token budget heuristic: 1500 input, 800 output. Refines
  // based on history in a follow-up; this is the seed.
  const INPUT_TOKENS = 1500
  const OUTPUT_TOKENS = 800
  const stepCost = (m: ModelCostRow): number =>
    (INPUT_TOKENS * m.input_cost_per_million + OUTPUT_TOKENS * m.output_cost_per_million) / 1_000_000
  const costs = cloud.map(stepCost).sort((a, b) => a - b)
  return { min: costs[0], max: costs[costs.length - 1] }
}

// ── Duration estimate (history-driven with heuristic fallback) ─────────────

async function estimateDurationSeconds(numSteps: number, parallelGroups: number): Promise<{ min: number; max: number }> {
  // Pull median latency from the most recent 50 completed tasks with a
  // similar step count (within ±2). If we don't have enough history,
  // fall back to a heuristic: 8s per serial step, 12s per parallel group.
  try {
    const r = await query<{ latency_ms: string; subtask_count: string }>(
      `SELECT t.latency_ms::text AS latency_ms, COUNT(s.id)::text AS subtask_count
       FROM tasks t
       LEFT JOIN subtasks s ON s.task_id = t.id
       WHERE t.status = 'completed'
         AND t.latency_ms IS NOT NULL
       GROUP BY t.id
       HAVING COUNT(s.id) BETWEEN $1 AND $2
       ORDER BY t.completed_at DESC
       LIMIT 50`,
      [Math.max(1, numSteps - 2), numSteps + 2],
    )
    const ms = r.rows.map((row) => Number(row.latency_ms)).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b)
    if (ms.length >= 5) {
      const median = ms[Math.floor(ms.length / 2)]
      // ±35% bracket around the historical median.
      return {
        min: Math.max(5, Math.round((median * 0.65) / 1000)),
        max: Math.round((median * 1.35) / 1000),
      }
    }
  } catch {
    // History unavailable - fall through to heuristic.
  }
  const serial = Math.max(0, numSteps - parallelGroups)
  const min = serial * 8 + parallelGroups * 12
  const max = Math.round(min * 2.5)
  return { min: Math.max(5, min), max: Math.max(min + 5, max) }
}

// ── External resources sniffer ─────────────────────────────────────────────

function extractDomains(text: string): string[] {
  const matches = text.match(/\b([a-z0-9-]+\.)+[a-z]{2,}\b/gi) ?? []
  const seen = new Set<string>()
  for (const m of matches) seen.add(m.toLowerCase())
  return Array.from(seen)
}
function extractTools(plan: ExecutionPlan): string[] {
  const seen = new Set<string>()
  for (const s of plan.subtasks) seen.add(s.assistant)
  return Array.from(seen)
}

// ── buildPlanCard / persistence ────────────────────────────────────────────

async function loadAssistants(): Promise<AssistantListItem[]> {
  const r = await query<AssistantListItem>(
    "SELECT id, slug, name, description, model, system_prompt, tools, temperature, max_tokens, is_default, enabled, routing_tier FROM assistants WHERE enabled = true",
  )
  return r.rows
}

function buildSummary(plan: ExecutionPlan, prompt: string): string {
  // Prefer the planner's own reasoning line; fall back to a one-liner
  // derived from the user prompt.
  const reasoning = (plan.reasoning ?? "").split("\n")[0]?.trim() ?? ""
  if (reasoning.length > 0) return reasoning.slice(0, 200)
  return prompt.split("\n")[0]?.trim().slice(0, 200) ?? "Plan"
}

function inferOutputFormat(plan: ExecutionPlan, prompt: string): string {
  const text = `${prompt} ${plan.reasoning ?? ""}`.toLowerCase()
  if (/\.xlsx|spreadsheet|excel/.test(text)) return "xlsx"
  if (/\.md|markdown\s+(?:doc|document|report)/.test(text)) return "markdown"
  if (/\.pdf/.test(text)) return "pdf"
  if (/\.json/.test(text)) return "json"
  return "text"
}

export async function buildPlanCard(
  request: NormalizedRequest,
  clarificationContext: ClarificationContext,
): Promise<PlanCard> {
  await refreshCostCache()

  const assistants = await loadAssistants()
  const plan = await generatePlan(request.prompt, assistants, request.conversationHistory)

  const stepBracket = estimateStepCost()
  const planCardSteps: PlanCardStep[] = plan.subtasks.map((s) => ({
    id: s.key,
    description: s.description,
    agent_type: s.assistant,
    depends_on: s.depends_on,
    estimated_cost_min: stepBracket.min,
    estimated_cost_max: stepBracket.max,
  }))

  const sensitive: SensitiveOperation[] = []
  for (const s of plan.subtasks) {
    for (const hit of detectHardLimits(s)) {
      sensitive.push(hit)
    }
  }

  // Parallel groups = number of distinct depends_on signatures.
  const parallelGroups = new Set(plan.subtasks.map((s) => s.depends_on.sort().join(","))).size
  const duration = await estimateDurationSeconds(plan.subtasks.length, parallelGroups)

  const totalCostMin = stepBracket.min * plan.subtasks.length
  const totalCostMax = stepBracket.max * plan.subtasks.length

  const externalResources = {
    domains: extractDomains(`${request.prompt} ${plan.reasoning ?? ""}`),
    tools: extractTools(plan),
  }

  const summary = buildSummary(plan, request.prompt)
  const outputFormat = inferOutputFormat(plan, request.prompt)

  // Persist with status = pending_approval and link the row to the
  // task. We DON'T set tasks.plan_card_id here - that's done by
  // presentPlanCard when the task formally enters Phase 3.
  const inserted = await query<{ id: string }>(
    `INSERT INTO plan_cards
       (task_id, summary, steps, estimated_cost_min, estimated_cost_max,
        estimated_duration_seconds_min, estimated_duration_seconds_max,
        external_resources, sensitive_operations, output_format, status)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, 'pending_approval')
     RETURNING id`,
    [
      request.taskId,
      summary,
      JSON.stringify(planCardSteps),
      totalCostMin,
      totalCostMax,
      duration.min,
      duration.max,
      JSON.stringify(externalResources),
      JSON.stringify(sensitive),
      outputFormat,
    ],
  )

  return {
    id: inserted.rows[0].id,
    task_id: request.taskId,
    summary,
    steps: planCardSteps,
    estimated_cost_min: totalCostMin,
    estimated_cost_max: totalCostMax,
    estimated_duration_seconds_min: duration.min,
    estimated_duration_seconds_max: duration.max,
    external_resources: externalResources,
    sensitive_operations: sensitive,
    output_format: outputFormat,
    status: "pending_approval",
    best_effort_low_confidence: clarificationContext.bestEffortLowConfidence,
  }
}

// ── presentPlanCard / blocking resume pattern ──────────────────────────────

/**
 * Move the task into Phase 3 (Approve) and emit the plan_card_ready WS
 * event. Mirrors the existing approval-blocking pattern at
 * worker.ts:161-164: set lifecycle_phase='plan', status='awaiting_input',
 * link plan_card_id, broadcast, then return. The BullMQ worker exits
 * cleanly. The route POST /tasks/:id/plan-card/respond (Step 6) calls
 * resolvePlanCard() to resume.
 */
export async function presentPlanCard(taskId: string, planCard: PlanCard): Promise<void> {
  // Inline UPDATE (rather than setTaskPhase) so plan_card_id +
  // lifecycle_phase + status all flip atomically. The status mapping
  // matches lib/lifecycle.ts's PHASE_TO_STATUS for 'plan'
  // ('awaiting_input') - keep them in sync.
  await query(
    `UPDATE tasks
        SET plan_card_id = $1,
            lifecycle_phase = 'plan',
            status = 'awaiting_input'
      WHERE id = $2`,
    [planCard.id, taskId],
  )

  broadcastEvent({
    type: "plan_card_ready",
    task_id: taskId,
    data: {
      planCard: {
        id: planCard.id,
        summary: planCard.summary,
        steps: planCard.steps,
        estimated_cost_min: planCard.estimated_cost_min,
        estimated_cost_max: planCard.estimated_cost_max,
        estimated_duration_seconds_min: planCard.estimated_duration_seconds_min,
        estimated_duration_seconds_max: planCard.estimated_duration_seconds_max,
        external_resources: planCard.external_resources,
        sensitive_operations: planCard.sensitive_operations,
        output_format: planCard.output_format,
        best_effort_low_confidence: planCard.best_effort_low_confidence ?? false,
      },
    },
    timestamp: new Date().toISOString(),
  })

  logEvent("info", "plan_card", `Plan Card pending approval: ${planCard.id}`, {
    taskId,
    metadata: {
      step_count: planCard.steps.length,
      sensitive_count: planCard.sensitive_operations.length,
      cost_min: planCard.estimated_cost_min,
      cost_max: planCard.estimated_cost_max,
    },
  })
}

/**
 * Resolve a Plan Card response from the user. Called by the API route
 * handler. Returns the updated card row; the route is responsible for
 * resuming the BullMQ job (or restarting the lifecycle for 'restarted').
 */
export async function resolvePlanCard(
  taskId: string,
  planCardId: string,
  response: PlanCardResponse,
): Promise<PlanCard> {
  switch (response.action) {
    case "approved":
      await query(
        `UPDATE plan_cards
            SET status = 'approved', approved_at = NOW(), updated_at = NOW()
          WHERE id = $1 AND task_id = $2`,
        [planCardId, taskId],
      )
      // setTaskPhase advances lifecycle_phase + status atomically. We
      // suppress its own broadcast because the route layer
      // (POST /v1/tasks/:id/plan-card/respond) emits its own
      // task_phase_changed with the action context attached.
      await setTaskPhase(taskId, "execute", { broadcast: false })
      logEvent("info", "plan_card", `Plan Card approved: ${planCardId}`, { taskId })
      break

    case "rejected":
      await query(
        `UPDATE plan_cards
            SET status = 'rejected', updated_at = NOW()
          WHERE id = $1 AND task_id = $2`,
        [planCardId, taskId],
      )
      await setTaskPhase(taskId, "cancelled", { broadcast: false })
      logEvent("info", "plan_card", `Plan Card rejected: ${planCardId}`, { taskId })
      break

    case "edited":
    case "restarted":
      // Mark the existing card as superseded; the route re-invokes
      // buildPlanCard() with the user's edits / fresh prompt.
      await query(
        `UPDATE plan_cards
            SET status = 'superseded', updated_at = NOW()
          WHERE id = $1 AND task_id = $2`,
        [planCardId, taskId],
      )
      // Inline UPDATE because we also need to clear plan_card_id
      // atomically - setTaskPhase doesn't touch the FK column.
      await query(
        `UPDATE tasks
            SET plan_card_id = NULL,
                lifecycle_phase = $2
          WHERE id = $1`,
        [taskId, response.action === "restarted" ? "intake" : "plan"],
      )
      logEvent("info", "plan_card", `Plan Card ${response.action}: ${planCardId}`, {
        taskId,
        metadata: { edits_count: response.edits?.length ?? 0 },
      })
      break
  }

  const r = await query<{
    id: string; task_id: string; summary: string; steps: PlanCardStep[];
    estimated_cost_min: string; estimated_cost_max: string;
    estimated_duration_seconds_min: number; estimated_duration_seconds_max: number;
    external_resources: { domains: string[]; tools: string[] };
    sensitive_operations: SensitiveOperation[];
    output_format: string;
    status: PlanCard["status"];
  }>(
    `SELECT id, task_id, summary, steps, estimated_cost_min, estimated_cost_max,
            estimated_duration_seconds_min, estimated_duration_seconds_max,
            external_resources, sensitive_operations, output_format, status
       FROM plan_cards WHERE id = $1`,
    [planCardId],
  )
  const row = r.rows[0]
  return {
    id: row.id,
    task_id: row.task_id,
    summary: row.summary,
    steps: row.steps,
    estimated_cost_min: Number(row.estimated_cost_min),
    estimated_cost_max: Number(row.estimated_cost_max),
    estimated_duration_seconds_min: row.estimated_duration_seconds_min,
    estimated_duration_seconds_max: row.estimated_duration_seconds_max,
    external_resources: row.external_resources,
    sensitive_operations: row.sensitive_operations,
    output_format: row.output_format,
    status: row.status,
  }
}

/**
 * Test seam: Tier 3 hard-limit detection. Exposed for the test suite
 * to exercise each of the six categories without round-tripping the
 * planner.
 */
export const _testing = { detectHardLimits, HARD_LIMIT_PATTERNS }
