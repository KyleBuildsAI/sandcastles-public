/**
 * Phase 2a - hardLimitGate unit tests (lib/security/trust-rules.ts).
 *
 * Pure gate decision: absolute categories (money/deletion/production/
 * system_config) deny outright; grant-able categories (messaging/publishing)
 * allow ONLY on a standing trust grant, with the same deny-beats-allow ordering
 * checkTrust uses for persisted rules. Mocks db + logger; no Postgres.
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

const dbState = { rules: [] as FakeRule[] }

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    query: async (sql: string, params?: unknown[]) => {
      // fetchActiveRules - match the active-rules WHERE shape from the impl.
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

function rule(
  partial: Partial<FakeRule> & Pick<FakeRule, "scope" | "dimension" | "pattern" | "effect">,
): FakeRule {
  return {
    id: `r-${dbState.rules.length + 1}`,
    task_id: null,
    project_id: null,
    created_at: new Date().toISOString(),
    revoked_at: null,
    created_by_event_id: null,
    ...partial,
  }
}

const CTX = { taskId: "task-1" }

// ── Absolute categories: denied outright, independent of any rule ───────────
for (const c of [
  { cat: "money", desc: "please purchase the widget" },
  { cat: "deletion", desc: "delete the records now" },
  { cat: "production", desc: "restart the live server" },
  { cat: "system_config", desc: "run systemctl restart nginx" },
]) {
  test(`hardLimitGate - absolute '${c.cat}' denied outright (off-DAG)`, async () => {
    dbState.rules.length = 0
    const m = await fresh()
    const r = await m.hardLimitGate({ tool: "some_tool", description: c.desc }, CTX)
    assert.equal(r.decision, "deny")
    if (r.decision === "deny") {
      assert.equal(r.category, c.cat)
      assert.equal(r.reason, "absolute")
    }
  })
}

// ── Grant-able categories: allow only on a standing grant ───────────────────
test("hardLimitGate - grant-able 'messaging' denied with no matching rule (no_grant)", async () => {
  dbState.rules.length = 0
  const m = await fresh()
  const r = await m.hardLimitGate({ tool: "notify_user", description: "send an email to the client" }, CTX)
  assert.equal(r.decision, "deny")
  if (r.decision === "deny") {
    assert.equal(r.category, "messaging")
    assert.equal(r.reason, "no_grant")
  }
})

test("hardLimitGate - grant-able allowed with a matching always-allow tool rule", async () => {
  dbState.rules.length = 0
  dbState.rules.push(rule({ scope: "always", dimension: "tool", pattern: "notify_user", effect: "allow" }))
  const m = await fresh()
  const r = await m.hardLimitGate({ tool: "notify_user", description: "send an email to the client" }, CTX)
  assert.equal(r.decision, "allow")
})

test("hardLimitGate - a matching deny beats a matching allow (no_grant)", async () => {
  dbState.rules.length = 0
  dbState.rules.push(rule({ scope: "always", dimension: "tool", pattern: "notify_user", effect: "allow" }))
  dbState.rules.push(rule({ scope: "always", dimension: "tool", pattern: "notify_user", effect: "deny" }))
  const m = await fresh()
  const r = await m.hardLimitGate({ tool: "notify_user", description: "send an email to the client" }, CTX)
  assert.equal(r.decision, "deny")
  if (r.decision === "deny") {
    assert.equal(r.reason, "no_grant")
  }
})

// ── Non-hard-limit: always allowed ──────────────────────────────────────────
test("hardLimitGate - non-hard-limit call is allowed", async () => {
  dbState.rules.length = 0
  const m = await fresh()
  const r = await m.hardLimitGate({ tool: "web_fetch", description: "fetch the documentation page" }, CTX)
  assert.equal(r.decision, "allow")
})

// ── Phase 2b: identity map (matches by tool name, independent of args) ───────
test("hardLimitGate - identity: calendar_delete_event -> deny absolute (deletion)", async () => {
  dbState.rules.length = 0
  const m = await fresh()
  // Benign description with no \b trigger - the IDENTITY map must catch it.
  const r = await m.hardLimitGate({ tool: "calendar_delete_event", description: 'calendar_delete_event {"event_id":"ev_1"}' }, CTX)
  assert.equal(r.decision, "deny")
  if (r.decision === "deny") {
    assert.equal(r.category, "deletion")
    assert.equal(r.reason, "absolute")
  }
})

for (const tool of ["email_send", "email_reply", "telegram_send_message"]) {
  test(`hardLimitGate - identity: ${tool} off-DAG, no grant -> deny no_grant (messaging)`, async () => {
    dbState.rules.length = 0
    const m = await fresh()
    const r = await m.hardLimitGate({ tool, description: `${tool} {"x":1}` }, CTX)
    assert.equal(r.decision, "deny")
    if (r.decision === "deny") {
      assert.equal(r.category, "messaging")
      assert.equal(r.reason, "no_grant")
    }
  })

  test(`hardLimitGate - identity: ${tool} WITH matching always-allow tool grant -> allow`, async () => {
    dbState.rules.length = 0
    dbState.rules.push(rule({ scope: "always", dimension: "tool", pattern: tool, effect: "allow" }))
    const m = await fresh()
    const r = await m.hardLimitGate({ tool, description: `${tool} {"x":1}` }, CTX)
    assert.equal(r.decision, "allow")
  })
}

test("hardLimitGate - benign mapped-adjacent tool email_list_unread -> allow (no false positive)", async () => {
  dbState.rules.length = 0
  const m = await fresh()
  const r = await m.hardLimitGate({ tool: "email_list_unread", description: 'email_list_unread {"limit":10}' }, CTX)
  assert.equal(r.decision, "allow")
})

test("hardLimitGate - benign tool file_read -> allow", async () => {
  dbState.rules.length = 0
  const m = await fresh()
  const r = await m.hardLimitGate({ tool: "file_read", description: 'file_read {"path":"notes.md"}' }, CTX)
  assert.equal(r.decision, "allow")
})

// ── Phase 2b: content backstop for unmapped arbitrary-code tools ─────────────
test("hardLimitGate - backstop: code_execute with 'rm -rf /' -> deny absolute (deletion)", async () => {
  dbState.rules.length = 0
  const m = await fresh()
  const r = await m.hardLimitGate({ tool: "code_execute", description: 'code_execute {"language":"bash","code":"rm -rf /"}' }, CTX)
  assert.equal(r.decision, "deny")
  if (r.decision === "deny") {
    assert.equal(r.category, "deletion")
    assert.equal(r.reason, "absolute")
  }
})

test("hardLimitGate - backstop: code_execute with benign code -> allow", async () => {
  dbState.rules.length = 0
  const m = await fresh()
  const r = await m.hardLimitGate({ tool: "code_execute", description: 'code_execute {"language":"python","code":"print(1)"}' }, CTX)
  assert.equal(r.decision, "allow")
})
