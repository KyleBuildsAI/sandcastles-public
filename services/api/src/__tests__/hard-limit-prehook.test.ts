/**
 * Phase 2a - hardLimitPreHook unit tests (lib/tools/registry.ts).
 *
 * The pre-hook stands down on the orchestrated DAG path (a resolved subtaskId)
 * and otherwise runs the deterministic hard-limit gate, mapping a deny to the
 * two operator deny messages. Imports registry (heavy graph) with db + logger
 * mocked; the pre-hook is exercised directly via the _testing seam (no dispatch,
 * no executeTool), so only the trust_rules active-rules SELECT is hit.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import type { ToolContext } from "../lib/tools/registry.js"

interface FakeRule {
  id: string
  scope: string
  dimension: string
  pattern: string
  effect: string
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
            return e(a) - e(b)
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

// Dynamic import AFTER the mocks so registry's db/logger imports resolve to the
// fakes. Imported once; the pre-hook reads dbState live per call.
const { _testing } = await import("../lib/tools/registry.js")
const hardLimitPreHook = _testing.hardLimitPreHook

const baseCtx: ToolContext = { assistantId: "a", workspaceDir: "/w" }

test("hardLimitPreHook - DAG path (resolved subtaskId) stands down -> continue", async () => {
  dbState.rules.length = 0
  // 'buy' would trip the money hard limit, but a resolved subtaskId means the
  // worker approval flow owns this call, so the gate stands down.
  const r = await hardLimitPreHook("buy_tool", { note: "please purchase" }, { ...baseCtx, subtaskId: "real-sub" })
  assert.equal(r.action, "continue")
})

test("hardLimitPreHook - off-DAG absolute (deletion) -> deny with the absolute message", async () => {
  dbState.rules.length = 0
  const r = await hardLimitPreHook("cleanup", { sql: "delete the rows" }, baseCtx)
  assert.equal(r.action, "deny")
  if (r.action === "deny") {
    assert.equal(r.output.success, false)
    assert.equal(r.output.result, "")
    assert.equal(
      r.output.error,
      "Blocked: 'deletion' actions are not permitted outside an approved orchestrated task; there is no way to confirm here.",
    )
  }
})

test("hardLimitPreHook - off-DAG grant-able with no grant -> deny with the no_grant message", async () => {
  dbState.rules.length = 0
  const r = await hardLimitPreHook("notify_user", { body: "send an email" }, baseCtx)
  assert.equal(r.action, "deny")
  if (r.action === "deny") {
    assert.equal(
      r.output.error,
      "'notify_user' (messaging) needs a standing trust grant. Add an allow rule, then retry.",
    )
  }
})

test("hardLimitPreHook - off-DAG grant-able WITH a matching always-allow grant -> continue", async () => {
  dbState.rules.length = 0
  dbState.rules.push({
    id: "r1", scope: "always", dimension: "tool", pattern: "notify_user", effect: "allow",
    task_id: null, project_id: null, created_at: new Date().toISOString(), revoked_at: null, created_by_event_id: null,
  })
  const r = await hardLimitPreHook("notify_user", { body: "send an email" }, baseCtx)
  assert.equal(r.action, "continue")
})

// ── Phase 2b: identity map at the hook layer ────────────────────────────────
test("hardLimitPreHook - DAG defer holds for a MAPPED tool (calendar_delete_event + subtaskId) -> continue", async () => {
  dbState.rules.length = 0
  const r = await hardLimitPreHook("calendar_delete_event", { event_id: "ev_1" }, { ...baseCtx, subtaskId: "real-sub" })
  assert.equal(r.action, "continue")
})

test("hardLimitPreHook - identity: calendar_delete_event off-DAG -> deny with the absolute message", async () => {
  dbState.rules.length = 0
  // Benign args (no \b trigger) - the identity map, not the content scan, denies.
  const r = await hardLimitPreHook("calendar_delete_event", { event_id: "ev_1" }, baseCtx)
  assert.equal(r.action, "deny")
  if (r.action === "deny") {
    assert.equal(
      r.output.error,
      "Blocked: 'deletion' actions are not permitted outside an approved orchestrated task; there is no way to confirm here.",
    )
  }
})

test("hardLimitPreHook - identity: email_send off-DAG, no grant -> deny with the no_grant message", async () => {
  dbState.rules.length = 0
  const r = await hardLimitPreHook("email_send", { to: "a@b.com", subject: "hi", body: "thanks, talk soon" }, baseCtx)
  assert.equal(r.action, "deny")
  if (r.action === "deny") {
    assert.equal(
      r.output.error,
      "'email_send' (messaging) needs a standing trust grant. Add an allow rule, then retry.",
    )
  }
})
