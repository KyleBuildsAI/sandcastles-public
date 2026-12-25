/**
 * Chapter 30 - Scoped Trust System (Step 5 / Section A.3).
 *
 * Wraps the existing three-tier approval module at lib/approval.ts.
 * Does NOT delete it. Tier 3 PIN flow stays exactly as it is - this
 * module's job is to decide whether a tool call (a) auto-allows from
 * a stored rule, (b) auto-denies from a stored rule, or (c) needs to
 * ask the user. When the answer is "ask", a Tier 3 hard limit forces
 * `decision: 'ask'` with `hardLimitTier: 3` regardless of any
 * always-allow rule the user might have on file.
 *
 * Evaluation order: deny → ask → allow. First match wins. A deny at
 * any scope cannot be overridden by an allow at any other scope.
 *
 * Four scopes:
 *   - `once`    ephemeral, in-memory cache for the current call only
 *   - `task`    persisted with task_id, auto-revoked when task ends
 *   - `project` persisted with project_id, lasts until manual revoke
 *   - `always`  persisted globally, lasts until manual revoke
 *
 * Three dimensions:
 *   - `source`  web domains, MCP servers, file paths
 *   - `tool`    specific tools or tool patterns
 *   - `action`  what the tool does (read/write/delete)
 *
 * Every grant, revoke, use, and hard-limit-block is logged to
 * `trust_audit_log`.
 */
import { query } from "../db.js"
import { logEvent } from "../observability/logger.js"
import { HARD_LIMIT_PATTERNS, TOOL_HARD_LIMITS } from "./hard-limits.js"

// ── Public types ───────────────────────────────────────────────────────────

export type TrustScope = "once" | "task" | "project" | "always"
export type TrustDimension = "source" | "tool" | "action"
export type TrustEffect = "allow" | "deny" | "deny_block"

export interface TrustRule {
  id: string
  scope: TrustScope
  dimension: TrustDimension
  pattern: string
  effect: TrustEffect
  task_id: string | null
  project_id: string | null
  created_at: string
  revoked_at: string | null
  created_by_event_id: string | null
}

export interface ToolCall {
  /** Tool identifier - e.g. "web_fetch", "Bash", "Gmail". */
  tool: string
  /** Optional source - domain, file path, MCP server name. */
  source?: string
  /** Optional action - read, write, delete, send. */
  action?: string
  /** Free-text human-readable description for the trust prompt. */
  description: string
}

export interface TaskContext {
  /** Null for owner operations outside a coding task; audit FK stays null. */
  taskId: string | null
  projectId?: string | null
}

export interface TrustDecision {
  decision: "allow" | "deny" | "ask"
  matchedRule?: TrustRule
  /** Always all four when decision === 'ask' AND hardLimitTier !== 3. */
  scopeButtons?: Array<TrustScope>
  /** Set to 3 when the call hits a §A.3 hard-limit category. Forces
   *  PIN entry; the four scope buttons do NOT apply at Tier 3. */
  hardLimitTier?: 1 | 2 | 3
}

// ── Tier-3 hard-limit detection (matches Plan-Card module's matchers) ─────

// HARD_LIMIT_PATTERNS lives in lib/security/hard-limits.ts so a
// single change updates this module AND the Plan Card sensitive-op
// detector in lockstep. The matchers here run against the ToolCall
// envelope (tool + source + action + description) which is broader
// than the planner's per-step description.

function envelopeText(call: ToolCall): string {
  return [call.tool, call.source ?? "", call.action ?? "", call.description].join(" ")
}

function detectHardLimit(call: ToolCall): { tier: 3; category: string } | null {
  // Action-level explicit signal: any call whose `action` is itself one
  // of the bad verbs gets tier 3.
  const action = (call.action ?? "").toLowerCase()
  for (const { category, rx } of HARD_LIMIT_PATTERNS) {
    if (rx.test(envelopeText(call))) return { tier: 3, category }
    if (action && rx.test(action)) return { tier: 3, category }
  }
  return null
}

// ── Once-scope ephemeral cache ─────────────────────────────────────────────
//
// Once-scope rules are NEVER persisted; they live for a single call.
// We model them as an in-memory set keyed by (taskId, pattern, effect).
// The route layer (Step 6) inserts entries here right after the user
// taps "Once" in a permission prompt; checkTrust() consumes the entry
// (deletes it after match) so the next call hits ask again.

interface OnceKey { taskId: string | null; dimension: TrustDimension; pattern: string }

const onceAllowCache = new Map<string, { effect: TrustEffect; until: number }>()
const ONCE_TTL_MS = 60_000 // 60s - generous enough to cover one tool round-trip

function onceKey(k: OnceKey): string {
  return `${k.taskId}::${k.dimension}::${k.pattern.toLowerCase()}`
}

function readOnce(k: OnceKey): TrustEffect | null {
  const hit = onceAllowCache.get(onceKey(k))
  if (!hit) return null
  if (hit.until < Date.now()) { onceAllowCache.delete(onceKey(k)); return null }
  // Consume the entry - once means once.
  onceAllowCache.delete(onceKey(k))
  return hit.effect
}

function writeOnce(k: OnceKey, effect: TrustEffect): void {
  onceAllowCache.set(onceKey(k), { effect, until: Date.now() + ONCE_TTL_MS })
}

/** Test seam - wipe ephemeral once-scope cache. */
export function _resetOnceCache(): void {
  onceAllowCache.clear()
}

// ── Pattern matcher ────────────────────────────────────────────────────────

/**
 * Match a stored pattern against a tool call. Patterns can be:
 *   - Exact:        `Gmail(send)` matches the literal string
 *   - Tool-qualified: `Bash(git status)` → tool=Bash, action=git status
 *   - Source-prefixed: `web_fetch:arxiv.org` → tool=web_fetch source=arxiv.org
 *   - Wildcards:    `web_fetch:*` allows any source under web_fetch
 *
 * Match rules:
 *   - dimension=tool patterns match against `tool` (or tool(action)).
 *   - dimension=source patterns of form `tool:source` match the tool's
 *     source. Pattern `*` (or `<tool>:*`) matches any source.
 *   - dimension=action patterns match `action`.
 *   - All matches are case-insensitive.
 */
function patternMatches(rule: TrustRule, call: ToolCall): boolean {
  const p = rule.pattern.toLowerCase()
  const tool = call.tool.toLowerCase()
  const source = (call.source ?? "").toLowerCase()
  const action = (call.action ?? "").toLowerCase()

  // Wildcard match within a tool-qualified source pattern: web_fetch:*
  if (p.includes(":")) {
    const [pTool, pSource] = p.split(":", 2)
    if (pTool !== tool) return false
    if (pSource === "*") return true
    return pSource === source
  }

  switch (rule.dimension) {
    case "tool": {
      // Bash(git status) - full tool(args) form
      if (p.includes("(") && p.endsWith(")")) {
        const m = p.match(/^([^(]+)\(([^)]+)\)$/)
        if (!m) return false
        const [, ptool, paction] = m
        return ptool === tool && (action === paction || `${tool}(${action})`.toLowerCase() === p)
      }
      // Bare tool name
      return p === tool
    }
    case "source":
      return source === p
    case "action":
      return action === p
  }
}

// ── Cached rule fetch ──────────────────────────────────────────────────────

/**
 * Pull every active (revoked_at IS NULL) rule that could match the
 * call's task / project / global scope. We do this in one query rather
 * than three so the eval loop sees the rule ordered by specificity:
 *   1. task-scoped first
 *   2. project-scoped next
 *   3. always last
 * within each tier, deny rules are sorted before allow rules so the
 * deny-first rule applies even when an always-allow exists for the
 * same pattern (Hard Rule: "deny at any scope cannot be overridden").
 */
async function fetchActiveRules(ctx: TaskContext): Promise<TrustRule[]> {
  const r = await query<TrustRule>(
    `SELECT id, scope, dimension, pattern, effect,
            task_id, project_id, created_at, revoked_at, created_by_event_id
       FROM trust_rules
      WHERE revoked_at IS NULL
        AND (
              (scope = 'always')
           OR (scope = 'project' AND project_id = $1)
           OR (scope = 'task'    AND task_id    = $2)
            )
      ORDER BY
        CASE effect WHEN 'deny_block' THEN 0 WHEN 'deny' THEN 1 ELSE 2 END,
        CASE scope  WHEN 'task' THEN 0 WHEN 'project' THEN 1 ELSE 2 END,
        created_at DESC`,
    [ctx.projectId ?? null, ctx.taskId],
  )
  return r.rows
}

// ── Audit logging ──────────────────────────────────────────────────────────

async function audit(
  eventType: "grant" | "revoke" | "use" | "hard_limit_block",
  pattern: string,
  triggeredBy: string,
  options: { ruleId?: string | null; taskId?: string | null } = {},
): Promise<void> {
  try {
    await query(
      `INSERT INTO trust_audit_log (event_type, rule_id, task_id, pattern, triggered_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [eventType, options.ruleId ?? null, options.taskId ?? null, pattern, triggeredBy],
    )
  } catch (err) {
    // Audit-log writes are advisory: don't crash the request loop on a
    // DB hiccup. Log the failure and move on.
    logEvent("warn", "trust_audit", `audit insert failed: ${err instanceof Error ? err.message : String(err)}`, {
      taskId: options.taskId ?? undefined,
    })
  }
}

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Decide whether a tool call can proceed without bothering the user.
 * Always emits a `use` audit-log entry on a definitive allow/deny
 * (NOT on `ask`, since the user hasn't actually decided yet).
 */
export async function checkTrust(call: ToolCall, context: TaskContext): Promise<TrustDecision> {
  // 1. Hard-limit short-circuit. ALWAYS forces ask + tier 3 regardless
  //    of stored rules. Logged as hard_limit_block.
  const hardLimit = detectHardLimit(call)
  if (hardLimit) {
    await audit("hard_limit_block", call.description, "checkTrust", { taskId: context.taskId })
    return {
      decision: "ask",
      hardLimitTier: 3,
    }
  }

  // 2. Once-scope ephemeral cache. Honored BEFORE persisted rules
  //    because once-scope is the user's most-recent explicit signal.
  for (const dim of ["tool", "source", "action"] as const) {
    const sample = dim === "tool" ? call.tool
                 : dim === "source" ? (call.source ?? "")
                 : (call.action ?? "")
    if (!sample) continue
    const onceEffect = readOnce({ taskId: context.taskId, dimension: dim, pattern: sample })
    if (onceEffect === "deny" || onceEffect === "deny_block") {
      await audit("use", sample, "checkTrust:once-deny", { taskId: context.taskId })
      return { decision: "deny" }
    }
    if (onceEffect === "allow") {
      await audit("use", sample, "checkTrust:once-allow", { taskId: context.taskId })
      return { decision: "allow" }
    }
  }

  // 3. Persisted rules - deny → ask → allow, first match wins.
  const rules = await fetchActiveRules(context)
  for (const rule of rules) {
    if (!patternMatches(rule, call)) continue

    if (rule.effect === "deny" || rule.effect === "deny_block") {
      await audit("use", rule.pattern, `checkTrust:${rule.effect}`, {
        ruleId: rule.id, taskId: context.taskId,
      })
      return { decision: "deny", matchedRule: rule }
    }
    if (rule.effect === "allow") {
      await audit("use", rule.pattern, "checkTrust:allow", {
        ruleId: rule.id, taskId: context.taskId,
      })
      return { decision: "allow", matchedRule: rule }
    }
  }

  // 4. No matching rule and no hard limit - ask the user. The route
  //    layer (Step 6) is responsible for emitting trust_prompt_required
  //    over WebSocket and waiting on the response.
  return {
    decision: "ask",
    scopeButtons: ["once", "task", "project", "always"],
  }
}

// ── Phase 2a: deterministic hard-limit gate for the executeTool pre-hook ────
//
// Wires the existing Tier-3 hard-limit detector into a deny/allow decision for
// the universal tool chokepoint (every non-DAG path). The six HARD_LIMIT
// categories split two ways:
//   - absolute   (money, deletion, production, system_config): always denied
//     off the orchestrated DAG path - there is no in-band way to confirm them.
//   - grant-able (messaging, publishing): allowed ONLY when a standing trust
//     grant (an `allow` rule with no overriding `deny`) matches the call.
//
// Reuses detectHardLimit + fetchActiveRules + patternMatches and checkTrust's
// exact persisted-rule ordering (fetchActiveRules sorts deny_block/deny before
// allow, so a matching deny beats a matching allow on first match). It is a
// PURE READ: it consults fetchActiveRules but writes NO audit row, so it is
// safe to call from the synchronous tool pipeline. The once-scope cache is
// intentionally NOT consulted (once-scope is ephemeral and keyed on a live
// taskId; a standing grant is a persisted rule). An unclassified hard-limit
// category (e.g. a future HARD_LIMIT_PATTERNS addition) fails closed as
// `absolute`.

const ABSOLUTE_HARD_LIMIT_CATEGORIES: ReadonlySet<string> = new Set([
  "money", "deletion", "production", "system_config",
])
const GRANTABLE_HARD_LIMIT_CATEGORIES: ReadonlySet<string> = new Set([
  "messaging", "publishing",
])

export type HardLimitGateResult =
  | { decision: "allow" }
  | { decision: "deny"; category: string; reason: "absolute" | "no_grant" }

export async function hardLimitGate(call: ToolCall, ctx: TaskContext): Promise<HardLimitGateResult> {
  // Phase 2b: identity map first (deterministic per tool), then the
  // detectHardLimit content scan as a backstop for arbitrary-code tools whose
  // danger lives in the arguments. The absolute/grant-able logic below is
  // unchanged from 2a; only the category source moved.
  const category = TOOL_HARD_LIMITS[call.tool] ?? detectHardLimit(call)?.category
  if (!category) return { decision: "allow" }

  if (ABSOLUTE_HARD_LIMIT_CATEGORIES.has(category)) {
    return { decision: "deny", category, reason: "absolute" }
  }

  if (GRANTABLE_HARD_LIMIT_CATEGORIES.has(category)) {
    // Allow only on a standing trust grant - same first-match, deny-beats-allow
    // ordering checkTrust uses for persisted rules.
    const rules = await fetchActiveRules(ctx)
    for (const rule of rules) {
      if (!patternMatches(rule, call)) continue
      if (rule.effect === "deny" || rule.effect === "deny_block") {
        return { decision: "deny", category, reason: "no_grant" }
      }
      if (rule.effect === "allow") {
        return { decision: "allow" }
      }
    }
    return { decision: "deny", category, reason: "no_grant" }
  }

  // Defensive default: any hard-limit category not explicitly grant-able fails
  // closed as absolute.
  return { decision: "deny", category, reason: "absolute" }
}

/**
 * Persist a trust grant from a permission-prompt response. Returns the
 * stored TrustRule (or a synthesized once-scope ephemeral). Audit-logs
 * the grant.
 */
export async function recordTrustGrant(args: {
  scope: TrustScope
  dimension: TrustDimension
  pattern: string
  effect: TrustEffect
  context: TaskContext
}): Promise<TrustRule> {
  const { scope, dimension, pattern, effect, context } = args

  // once-scope is ephemeral - never hits the database.
  if (scope === "once") {
    if (!context.taskId) throw new Error("Once grants require a specific task/call identifier");
    writeOnce(
      { taskId: context.taskId, dimension, pattern },
      effect,
    )
    const synthetic: TrustRule = {
      id: `once::${context.taskId}::${pattern}`,
      scope: "once",
      dimension,
      pattern,
      effect,
      task_id: context.taskId,
      project_id: null,
      created_at: new Date().toISOString(),
      revoked_at: null,
      created_by_event_id: null,
    }
    await audit("grant", pattern, "recordTrustGrant:once", { taskId: context.taskId })
    return synthetic
  }

  if (scope === "task" && !context.taskId) {
    throw new Error("task-scope rules require a taskId in TaskContext")
  }
  if (scope === "project" && !context.projectId) {
    throw new Error("project-scope rules require a projectId in TaskContext")
  }

  const inserted = await query<TrustRule>(
    `INSERT INTO trust_rules (scope, dimension, pattern, effect, task_id, project_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, scope, dimension, pattern, effect, task_id, project_id,
               created_at, revoked_at, created_by_event_id`,
    [
      scope, dimension, pattern, effect,
      scope === "task"    ? context.taskId   : null,
      scope === "project" ? context.projectId : null,
    ],
  )
  const rule = inserted.rows[0]
  await audit("grant", pattern, "recordTrustGrant", { ruleId: rule.id, taskId: context.taskId })
  return rule
}

/** Mark a stored rule as revoked. Once-scope synthetic rules don't
 *  need this (they self-evict on consumption / TTL). */
export async function revokeTrustRule(ruleId: string): Promise<void> {
  // once-scope synthetic ids start with "once::" - accept and no-op
  // so callers don't have to special-case.
  if (ruleId.startsWith("once::")) {
    onceAllowCache.delete(ruleId.slice(6)) // strip "once::"
    await audit("revoke", ruleId, "revokeTrustRule:once")
    return
  }
  const r = await query<{ pattern: string }>(
    `UPDATE trust_rules
        SET revoked_at = NOW()
      WHERE id = $1 AND revoked_at IS NULL
      RETURNING pattern`,
    [ruleId],
  )
  if (r.rows.length === 0) return
  await audit("revoke", r.rows[0].pattern, "revokeTrustRule", { ruleId })
}

/**
 * Auto-revoke every task-scoped rule when the task completes. Called
 * by the executor / worker on terminal task transitions. Logs each
 * auto-revoke individually so the audit trail explains why the rule
 * disappeared.
 */
export async function revokeTaskScopedRules(taskId: string): Promise<number> {
  const r = await query<{ id: string; pattern: string }>(
    `UPDATE trust_rules
        SET revoked_at = NOW()
      WHERE scope = 'task'
        AND task_id = $1
        AND revoked_at IS NULL
      RETURNING id, pattern`,
    [taskId],
  )
  for (const row of r.rows) {
    await audit("revoke", row.pattern, "revokeTaskScopedRules:auto", { ruleId: row.id, taskId })
  }
  return r.rows.length
}

export interface TrustRuleFilter {
  scope?: TrustScope
  dimension?: TrustDimension
  activeOnly?: boolean
  taskId?: string
  projectId?: string
}

export async function listTrustRules(filter: TrustRuleFilter = {}): Promise<TrustRule[]> {
  const conds: string[] = []
  const params: unknown[] = []
  let i = 1
  if (filter.scope)     { conds.push(`scope = $${i++}`);     params.push(filter.scope) }
  if (filter.dimension) { conds.push(`dimension = $${i++}`); params.push(filter.dimension) }
  if (filter.activeOnly) conds.push("revoked_at IS NULL")
  if (filter.taskId)    { conds.push(`task_id = $${i++}`);   params.push(filter.taskId) }
  if (filter.projectId) { conds.push(`project_id = $${i++}`);params.push(filter.projectId) }
  const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : ""
  const r = await query<TrustRule>(
    `SELECT id, scope, dimension, pattern, effect,
            task_id, project_id, created_at, revoked_at, created_by_event_id
       FROM trust_rules
       ${where}
       ORDER BY created_at DESC`,
    params,
  )
  return r.rows
}

/** Test seam. */
export const _testing = { detectHardLimit, patternMatches, HARD_LIMIT_PATTERNS }
