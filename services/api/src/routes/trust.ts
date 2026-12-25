/**
 * Chapter 30 - Scoped Trust API surface.
 *
 * Four endpoints:
 *   GET    /v1/trust/rules           list active (or all) rules
 *   POST   /v1/trust/rules            manual rule creation
 *   DELETE /v1/trust/rules/:id        revoke
 *   GET    /v1/trust/audit-log        time-windowed audit feed
 *
 * Auth applied globally in index.ts.
 */
import { Router } from "express"
import { query } from "../lib/db.js"
import { UUID_REGEX } from "../lib/validation.js"
import {
  recordTrustGrant, revokeTrustRule, listTrustRules,
  type TrustScope, type TrustDimension, type TrustEffect,
} from "../lib/security/trust-rules.js"

const router = Router()

const SCOPES = new Set<TrustScope>(["once", "task", "project", "always"])
const DIMENSIONS = new Set<TrustDimension>(["source", "tool", "action"])
const EFFECTS = new Set<TrustEffect>(["allow", "deny", "deny_block"])

// ── GET /v1/trust/rules ───────────────────────────────────────────────────
router.get("/v1/trust/rules", async (req, res) => {
  const { scope, dimension, active_only, task_id, project_id } = req.query as {
    scope?: string; dimension?: string; active_only?: string; task_id?: string; project_id?: string
  }
  try {
    const rules = await listTrustRules({
      scope:      scope     && SCOPES.has(scope as TrustScope)         ? (scope as TrustScope)         : undefined,
      dimension:  dimension && DIMENSIONS.has(dimension as TrustDimension) ? (dimension as TrustDimension) : undefined,
      activeOnly: active_only === "true" || active_only === "1",
      taskId:     task_id    && UUID_REGEX.test(task_id)    ? task_id    : undefined,
      projectId:  project_id && UUID_REGEX.test(project_id) ? project_id : undefined,
    })
    res.json({ rules })
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

// ── POST /v1/trust/rules - manual rule creation ──────────────────────────
router.post("/v1/trust/rules", async (req, res) => {
  const { scope, dimension, pattern, effect, task_id, project_id } = req.body as {
    scope?: string; dimension?: string; pattern?: string; effect?: string;
    task_id?: string; project_id?: string;
  }
  if (!scope     || !SCOPES.has(scope as TrustScope))         { res.status(400).json({ error: "scope must be once | task | project | always" }); return }
  if (!dimension || !DIMENSIONS.has(dimension as TrustDimension)) { res.status(400).json({ error: "dimension must be source | tool | action" }); return }
  if (!pattern   || pattern.length === 0)                     { res.status(400).json({ error: "pattern is required" }); return }
  if (pattern.length > 256)                                   { res.status(400).json({ error: "pattern too long (max 256 chars)" }); return }
  if (!effect    || !EFFECTS.has(effect as TrustEffect))      { res.status(400).json({ error: "effect must be allow | deny | deny_block" }); return }
  if (scope === "task"    && !task_id)                        { res.status(400).json({ error: "task scope requires task_id" }); return }
  if (scope === "project" && !project_id)                     { res.status(400).json({ error: "project scope requires project_id" }); return }

  try {
    const rule = await recordTrustGrant({
      scope: scope as TrustScope,
      dimension: dimension as TrustDimension,
      pattern,
      effect: effect as TrustEffect,
      context: { taskId: task_id ?? "", projectId: project_id ?? null },
    })
    res.status(201).json({ rule })
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

// ── DELETE /v1/trust/rules/:id ───────────────────────────────────────────
router.delete("/v1/trust/rules/:id", async (req, res) => {
  const id = req.params.id
  // Once-scope synthetic ids start with "once::" - accept those too.
  if (!id.startsWith("once::") && !UUID_REGEX.test(id)) {
    res.status(400).json({ error: "invalid rule id" })
    return
  }
  try {
    await revokeTrustRule(id)
    res.json({ revoked: true })
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

// ── GET /v1/trust/audit-log ──────────────────────────────────────────────
router.get("/v1/trust/audit-log", async (req, res) => {
  const { event_types, since, until, task_id, limit } = req.query as {
    event_types?: string; since?: string; until?: string; task_id?: string; limit?: string
  }
  const max = Math.min(parseInt(limit ?? "200", 10) || 200, 1000)
  const conds: string[] = []
  const params: unknown[] = []
  let i = 1
  if (event_types) {
    const types = event_types.split(",").map((t) => t.trim()).filter((t) => /^[a-z_]+$/.test(t))
    if (types.length > 0) {
      conds.push(`event_type = ANY($${i++}::text[])`)
      params.push(types)
    }
  }
  if (since) { conds.push(`created_at >= $${i++}`); params.push(since) }
  if (until) { conds.push(`created_at <= $${i++}`); params.push(until) }
  if (task_id && UUID_REGEX.test(task_id)) { conds.push(`task_id = $${i++}`); params.push(task_id) }

  const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : ""
  try {
    const r = await query<{
      id: string; event_type: string; rule_id: string | null; task_id: string | null;
      pattern: string; triggered_by: string; created_at: string;
    }>(
      `SELECT id, event_type, rule_id, task_id, pattern, triggered_by, created_at
         FROM trust_audit_log
         ${where}
         ORDER BY created_at DESC
         LIMIT ${max}`,
      params,
    )
    res.json({ entries: r.rows })
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

// ── GET /v1/trust/categories ──────────────────────────────────────────────
// The built-in "protected categories" - the high-stakes things an agent can
// never just do on its own. Plain-language metadata for the Trust page, so
// the rules that matter most are visible instead of buried in a sentence.
// Enforcement mirrors lib/security/trust-rules.ts:
//   always    → absolute hard limit (money/deletion/production/system_config):
//               never runs autonomously; needs you every time.
//   grantable → messaging/publishing: needs you, unless you grant a standing
//               "allow" rule for it.
const PROTECTED_CATEGORIES = [
  { id: "money",         label: "Spending money",        enforcement: "always",
    description: "Buying things, payments, subscriptions, checkouts, or anything that moves your money." },
  { id: "deletion",      label: "Deleting data",         enforcement: "always",
    description: "Destroying files or data - deleting, dropping database tables, wiping, rm -rf." },
  { id: "production",    label: "Touching production",   enforcement: "always",
    description: "Acting on the live system real people use, or anything marked prod/production." },
  { id: "system_config", label: "System configuration",  enforcement: "always",
    description: "Operating-system level changes - /etc, systemctl, permissions, firewall, cron." },
  { id: "messaging",     label: "Messaging people",      enforcement: "grantable",
    description: "Sending email, SMS, DMs, tweets, or notifications on your behalf to other people." },
  { id: "publishing",    label: "Publishing & deploying", enforcement: "grantable",
    description: "Putting content out publicly, deploying, or merging to main/production branches." },
] as const

router.get("/v1/trust/categories", async (_req, res) => {
  try {
    const counts = await query<{ effect: string; c: string }>(
      `SELECT effect, COUNT(*)::text AS c FROM trust_rules WHERE revoked_at IS NULL GROUP BY effect`,
    )
    const by_effect: Record<string, number> = { allow: 0, deny: 0, deny_block: 0 }
    for (const row of counts.rows) by_effect[row.effect] = parseInt(row.c, 10)
    res.json({
      categories: PROTECTED_CATEGORIES,
      rule_counts: by_effect,
      total_active_rules: by_effect.allow + by_effect.deny + by_effect.deny_block,
    })
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

export default router
