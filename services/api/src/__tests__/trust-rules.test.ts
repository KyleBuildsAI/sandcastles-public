/**
 * Trust-rules unit tests (Chapter 30 / Step 5).
 *
 * Covers the four scenarios the Builder Prompt requires plus audit-log
 * coverage:
 *   (a) cascading evaluation: deny → ask → allow, first match wins
 *   (b) hard-limit override: a Tier 3 call is NEVER auto-allowed even
 *       with an `always` rule on file
 *   (c) scope expiry on task completion: task-scoped rules auto-revoke
 *   (d) revocation works (manual revokeTrustRule)
 *   + audit-log entries fire for grant / revoke / use / hard_limit_block
 *
 * Mocks the db + logger layers; no Postgres, no real cache.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"

interface FakeRule {
  id: string
  scope: "once" | "task" | "project" | "always"
  dimension: "source" | "tool" | "action"
  pattern: string
  effect: "allow" | "deny" | "deny_block"
  task_id: string | null
  project_id: string | null
  created_at: string
  revoked_at: string | null
  created_by_event_id: string | null
}

interface AuditRow { event_type: string; pattern: string; rule_id: string | null; task_id: string | null; triggered_by: string }

const dbState = {
  rules: [] as FakeRule[],
  audit: [] as AuditRow[],
  nextId: 1,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string, params?: unknown[]) => {
      // Active rules query - match the WHERE clause shape from the impl.
      if (sql.includes("FROM trust_rules") && sql.includes("revoked_at IS NULL") && !sql.startsWith("UPDATE")) {
        const [projectId, taskId] = (params ?? []) as [string | null, string]
        const rows = dbState.rules
          .filter((r) => r.revoked_at === null)
          .filter((r) =>
            r.scope === "always"
            || (r.scope === "project" && r.project_id === projectId)
            || (r.scope === "task" && r.task_id === taskId),
          )
          .sort((a, b) => {
            const e = (x: FakeRule): number => x.effect === "deny_block" ? 0 : x.effect === "deny" ? 1 : 2
            const s = (x: FakeRule): number => x.scope === "task" ? 0 : x.scope === "project" ? 1 : 2
            if (e(a) !== e(b)) return e(a) - e(b)
            if (s(a) !== s(b)) return s(a) - s(b)
            return b.created_at.localeCompare(a.created_at)
          })
        return { rows }
      }
      // listTrustRules path - matches "FROM trust_rules" without the
      // active-rules WHERE shape.
      if (sql.includes("FROM trust_rules") && !sql.includes("revoked_at IS NULL\n        AND")) {
        return { rows: dbState.rules }
      }
      // INSERT a new rule
      if (sql.startsWith("INSERT INTO trust_rules")) {
        const [scope, dimension, pattern, effect, task_id, project_id] = (params ?? []) as [
          FakeRule["scope"], FakeRule["dimension"], string, FakeRule["effect"], string | null, string | null,
        ]
        const rule: FakeRule = {
          id: `rule-${dbState.nextId++}`, scope, dimension, pattern, effect,
          task_id, project_id,
          created_at: new Date().toISOString(),
          revoked_at: null, created_by_event_id: null,
        }
        dbState.rules.push(rule)
        return { rows: [rule] }
      }
      // Manual revoke by id
      if (sql.startsWith("UPDATE trust_rules") && sql.includes("WHERE id = $1")) {
        const [id] = (params ?? []) as [string]
        const rule = dbState.rules.find((r) => r.id === id && r.revoked_at === null)
        if (!rule) return { rows: [] }
        rule.revoked_at = new Date().toISOString()
        return { rows: [{ pattern: rule.pattern }] }
      }
      // Bulk revoke by task scope
      if (sql.startsWith("UPDATE trust_rules") && sql.includes("scope = 'task'")) {
        const [taskId] = (params ?? []) as [string]
        const affected = dbState.rules.filter((r) => r.scope === "task" && r.task_id === taskId && r.revoked_at === null)
        for (const r of affected) r.revoked_at = new Date().toISOString()
        return { rows: affected.map((r) => ({ id: r.id, pattern: r.pattern })) }
      }
      // Audit insert
      if (sql.startsWith("INSERT INTO trust_audit_log")) {
        const [event_type, rule_id, task_id, pattern, triggered_by] = (params ?? []) as [string, string | null, string | null, string, string]
        dbState.audit.push({ event_type, rule_id, task_id, pattern, triggered_by })
        return { rows: [] }
      }
      return { rows: [] }
    },
    pool: { end: async () => {} },
  },
})

mock.module("../lib/observability/logger.js", {
  namedExports: { logEvent: () => {} },
})

async function fresh(): Promise<typeof import("../lib/security/trust-rules.js")> {
  return import(`../lib/security/trust-rules.js?t=${Date.now()}-${Math.random()}`)
}

function reset(): void {
  dbState.rules.length = 0
  dbState.audit.length = 0
  dbState.nextId = 1
}

// ── (a) cascading evaluation: deny → ask → allow ──────────────────────────
test("(a) deny → ask → allow: first match wins; deny beats allow at any scope", async () => {
  reset()
  const m = await fresh()
  // Two rules on the same pattern: an always-allow AND a project-deny.
  // The deny MUST win even though the always-allow exists.
  await m.recordTrustGrant({
    scope: "always", dimension: "tool", pattern: "Bash", effect: "allow",
    context: { taskId: "t1", projectId: "p1" },
  })
  await m.recordTrustGrant({
    scope: "project", dimension: "tool", pattern: "Bash", effect: "deny",
    context: { taskId: "t1", projectId: "p1" },
  })

  const decision = await m.checkTrust(
    { tool: "Bash", action: "ls", description: "list files" },
    { taskId: "t1", projectId: "p1" },
  )
  assert.equal(decision.decision, "deny", "deny rule must beat the always-allow rule")
  assert.equal(decision.matchedRule?.effect, "deny")
})

test("(a.2) no matching rule and not a hard limit ⇒ ask with 4 scope buttons", async () => {
  reset()
  const m = await fresh()
  const decision = await m.checkTrust(
    { tool: "web_fetch", source: "arxiv.org", description: "fetch a paper" },
    { taskId: "t1" },
  )
  assert.equal(decision.decision, "ask")
  assert.deepEqual(decision.scopeButtons, ["once", "task", "project", "always"])
  assert.equal(decision.hardLimitTier, undefined)
})

test("(a.3) allow rule fires when no deny exists", async () => {
  reset()
  const m = await fresh()
  await m.recordTrustGrant({
    scope: "always", dimension: "source", pattern: "web_fetch:arxiv.org", effect: "allow",
    context: { taskId: "t1" },
  })
  const decision = await m.checkTrust(
    { tool: "web_fetch", source: "arxiv.org", description: "fetch a paper" },
    { taskId: "t1" },
  )
  assert.equal(decision.decision, "allow")
})

// ── (b) hard-limit override ────────────────────────────────────────────────
test("(b) Tier 3 hard-limit forces ask + hardLimitTier=3 even with an always-allow", async () => {
  reset()
  const m = await fresh()
  // User has reckless always-allow on Gmail. Even so, sending an email
  // (a hard limit per §A.3) must NOT auto-approve.
  await m.recordTrustGrant({
    scope: "always", dimension: "tool", pattern: "Gmail", effect: "allow",
    context: { taskId: "t1" },
  })

  const decision = await m.checkTrust(
    { tool: "Gmail", action: "send", description: "Send an email to the customer" },
    { taskId: "t1" },
  )
  assert.equal(decision.decision, "ask", "Tier 3 must force ask")
  assert.equal(decision.hardLimitTier, 3)
  // Hard limit ⇒ no scope buttons (route layer renders PIN entry instead).
  assert.equal(decision.scopeButtons, undefined)

  // hard_limit_block audit entry fired.
  const blocks = dbState.audit.filter((a) => a.event_type === "hard_limit_block")
  assert.equal(blocks.length, 1)
})

test("(b.2) all six §A.3 hard-limit categories trigger Tier 3", async () => {
  reset()
  const m = await fresh()
  const cases = [
    { description: "Pay $40 to Stripe for the new subscription" },
    { description: "Delete the old archive folder" },
    { description: "Send an email to the customer" },
    { description: "Publish the changelog" },
    { description: "Restart the production API container" },
    { description: "Edit /etc/nginx/sites-enabled/default" },
  ]
  for (const c of cases) {
    const decision = await m.checkTrust({ tool: "x", description: c.description }, { taskId: "t1" })
    assert.equal(decision.decision, "ask", `should ask for: ${c.description}`)
    assert.equal(decision.hardLimitTier, 3, `should be tier 3 for: ${c.description}`)
  }
})

// ── (c) scope expiry on task completion ───────────────────────────────────
test("(c) revokeTaskScopedRules() auto-revokes every active task-scoped rule for a task", async () => {
  reset()
  const m = await fresh()
  // Mix of scopes - only the task-scoped ones should be revoked.
  await m.recordTrustGrant({
    scope: "task", dimension: "tool", pattern: "Bash(ls)", effect: "allow",
    context: { taskId: "t1" },
  })
  await m.recordTrustGrant({
    scope: "task", dimension: "source", pattern: "arxiv.org", effect: "allow",
    context: { taskId: "t1" },
  })
  await m.recordTrustGrant({
    scope: "project", dimension: "tool", pattern: "Bash(ls)", effect: "allow",
    context: { taskId: "t1", projectId: "p1" },
  })
  await m.recordTrustGrant({
    scope: "always", dimension: "tool", pattern: "web_fetch", effect: "allow",
    context: { taskId: "t1" },
  })

  const revokedCount = await m.revokeTaskScopedRules("t1")
  assert.equal(revokedCount, 2, "exactly the two task-scoped rules should be revoked")

  // Project + always rules survived.
  const stillActive = dbState.rules.filter((r) => r.revoked_at === null)
  assert.equal(stillActive.length, 2)
  assert.ok(stillActive.every((r) => r.scope !== "task"))

  // Two auto-revoke audit rows landed.
  const autoRevokes = dbState.audit.filter(
    (a) => a.event_type === "revoke" && a.triggered_by === "revokeTaskScopedRules:auto",
  )
  assert.equal(autoRevokes.length, 2)
})

// ── (d) manual revocation ────────────────────────────────────────────────
test("(d) manual revokeTrustRule() flips revoked_at and audits", async () => {
  reset()
  const m = await fresh()
  const rule = await m.recordTrustGrant({
    scope: "always", dimension: "tool", pattern: "web_fetch", effect: "allow",
    context: { taskId: "t1" },
  })
  await m.revokeTrustRule(rule.id)

  const stored = dbState.rules.find((r) => r.id === rule.id)
  assert.ok(stored?.revoked_at !== null)
  // After revoke, checkTrust falls through to ask.
  const decision = await m.checkTrust({ tool: "web_fetch", description: "x" }, { taskId: "t1" })
  assert.equal(decision.decision, "ask")
  // Audit shows BOTH the original grant AND the revoke.
  assert.equal(dbState.audit.filter((a) => a.event_type === "grant").length, 1)
  assert.equal(dbState.audit.filter((a) => a.event_type === "revoke").length, 1)
})

// ── Audit-log shape: every check emits a `use` for definitive decisions ───
test("(e) checkTrust emits `use` audit on definitive allow / deny (not on ask)", async () => {
  reset()
  const m = await fresh()
  await m.recordTrustGrant({
    scope: "always", dimension: "tool", pattern: "web_fetch", effect: "allow",
    context: { taskId: "t1" },
  })
  reset()
  // Re-grant without resetting cache (audit was reset above).
  await m.recordTrustGrant({
    scope: "always", dimension: "tool", pattern: "web_fetch", effect: "allow",
    context: { taskId: "t1" },
  })
  // Allow path
  await m.checkTrust({ tool: "web_fetch", description: "fetch" }, { taskId: "t1" })
  // Ask path (different tool, no rule)
  await m.checkTrust({ tool: "Bash", action: "ls", description: "list" }, { taskId: "t1" })

  const useEvents = dbState.audit.filter((a) => a.event_type === "use")
  assert.equal(useEvents.length, 1, "exactly one `use` event for the allow path; ask must not emit `use`")
})

// ── Once-scope ephemeral cache ────────────────────────────────────────────
test("(f) once-scope grant is consumed on the next match (single-use)", async () => {
  reset()
  const m = await fresh()
  await m.recordTrustGrant({
    scope: "once", dimension: "tool", pattern: "web_fetch", effect: "allow",
    context: { taskId: "t1" },
  })
  const first = await m.checkTrust({ tool: "web_fetch", description: "fetch" }, { taskId: "t1" })
  assert.equal(first.decision, "allow", "once grant should fire on the first match")
  const second = await m.checkTrust({ tool: "web_fetch", description: "fetch" }, { taskId: "t1" })
  assert.equal(second.decision, "ask", "once grant must be consumed - second call falls back to ask")
})

// ── Pattern matcher edge cases ────────────────────────────────────────────
test("(g) pattern matcher: tool(action), source-prefix, wildcard", async () => {
  reset()
  const m = await fresh()
  const { _testing } = m
  // tool(action) form
  assert.equal(
    _testing.patternMatches(
      { id: "x", scope: "always", dimension: "tool", pattern: "Bash(git status)", effect: "allow",
        task_id: null, project_id: null, created_at: "", revoked_at: null, created_by_event_id: null },
      { tool: "Bash", action: "git status", description: "" },
    ),
    true,
  )
  // source-prefix
  assert.equal(
    _testing.patternMatches(
      { id: "x", scope: "always", dimension: "source", pattern: "web_fetch:arxiv.org", effect: "allow",
        task_id: null, project_id: null, created_at: "", revoked_at: null, created_by_event_id: null },
      { tool: "web_fetch", source: "arxiv.org", description: "" },
    ),
    true,
  )
  // wildcard
  assert.equal(
    _testing.patternMatches(
      { id: "x", scope: "always", dimension: "source", pattern: "web_fetch:*", effect: "allow",
        task_id: null, project_id: null, created_at: "", revoked_at: null, created_by_event_id: null },
      { tool: "web_fetch", source: "any-domain.com", description: "" },
    ),
    true,
  )
})
