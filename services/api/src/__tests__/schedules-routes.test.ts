/**
 * Schedules route tests (services/api/src/routes/schedules.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), schedules.js (syncSchedule /
 * removeRepeatable / runScheduledTask / validateCron), system-schedules.js,
 * and the dynamically-imported model-validation.js + llm.js. Uses the REAL
 * cron-parser (the route's own parseExpression in /preview-cron) and the
 * REAL validation.js (UUID_REGEX) so those branches are exercised live.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface ScheduleRow {
  id: string; name: string; description: string | null; cron: string;
  timezone: string; prompt: string | null; workflow_id: string | null;
  assistant_id: string | null; project_id: string | null;
  conversation_id: string | null; enabled: boolean;
  last_run_at: string | null; next_run_at: string | null; run_count: number;
  created_at: string; updated_at: string;
}

function makeSchedule(over: Partial<ScheduleRow> = {}): ScheduleRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Daily", description: null, cron: "0 8 * * *",
    timezone: "America/Los_Angeles", prompt: "do the thing",
    workflow_id: null, assistant_id: null, project_id: null,
    conversation_id: "c-1", enabled: true,
    last_run_at: null, next_run_at: null, run_count: 0,
    created_at: "2026-05-01T00:00:00Z", updated_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

interface TaskRow {
  id: string; schedule_id: string; status: string;
  created_at: string; completed_at: string | null; error_details: unknown | null;
}

const db = {
  schedules: [] as ScheduleRow[],
  tasks: [] as TaskRow[],
  conversations: [] as Array<{ id: string; title: string }>,
  assistants: [] as Array<{ id: string; enabled: boolean }>,
  projects: [] as Array<{ id: string }>,
  // call sinks for schedules.js mock
  synced: [] as string[],
  removedRepeatable: [] as string[],
  convSeq: 0,
  throwNext: false,
  // validateModelForExecution outcome toggle
  modelValidationOk: true,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── GET /v1/schedules list (optional enabled filter) ───────────
      if (s === "SELECT * FROM schedules ORDER BY name") {
        return { rows: [...db.schedules] }
      }
      if (s === "SELECT * FROM schedules WHERE enabled = true ORDER BY name") {
        return { rows: db.schedules.filter((x) => x.enabled) }
      }
      if (s === "SELECT * FROM schedules WHERE enabled = false ORDER BY name") {
        return { rows: db.schedules.filter((x) => !x.enabled) }
      }

      // ── recent runs for GET /v1/schedules/:id ──────────────────────
      if (s.startsWith("SELECT id, status, created_at, completed_at, error_details FROM tasks")) {
        const [sid] = params as [string]
        return { rows: db.tasks.filter((t) => t.schedule_id === sid) }
      }

      // ── DELETE probe (must precede the generic SELECT * by id) ─────
      if (s.startsWith("SELECT id, conversation_id FROM schedules WHERE id = $1")) {
        const [id] = params as [string]
        const row = db.schedules.find((x) => x.id === id)
        return { rows: row ? [{ id: row.id, conversation_id: row.conversation_id }] : [] }
      }

      // ── single schedule by id ──────────────────────────────────────
      if (s.startsWith("SELECT * FROM schedules WHERE id = $1")) {
        const [id] = params as [string]
        return { rows: db.schedules.filter((x) => x.id === id) }
      }

      // ── assistant existence probe ──────────────────────────────────
      if (s.startsWith("SELECT 1 FROM assistants WHERE id = $1 AND enabled = true")) {
        const [id] = params as [string]
        return { rows: db.assistants.filter((a) => a.id === id && a.enabled).map(() => ({ "?column?": 1 })) }
      }

      // ── project existence probe ────────────────────────────────────
      if (s.startsWith("SELECT 1 FROM projects WHERE id = $1")) {
        const [id] = params as [string]
        return { rows: db.projects.filter((p) => p.id === id).map(() => ({ "?column?": 1 })) }
      }

      // ── per-schedule conversation insert ───────────────────────────
      if (s.startsWith("INSERT INTO conversations (title) VALUES ($1) RETURNING id")) {
        const [title] = params as [string]
        db.convSeq += 1
        const id = `conv-${db.convSeq}`
        db.conversations.push({ id, title })
        return { rows: [{ id }] }
      }

      // ── schedule insert ────────────────────────────────────────────
      if (s.startsWith("INSERT INTO schedules")) {
        const [name, description, cron, tz, prompt, assistantId, projectId, conversationId, enabled] =
          params as [string, string | null, string, string, string, string | null, string | null, string, boolean]
        const row = makeSchedule({
          id: `sch-${db.schedules.length + 1}`,
          name, description, cron, timezone: tz, prompt,
          assistant_id: assistantId, project_id: projectId,
          conversation_id: conversationId, enabled,
        })
        db.schedules.push(row)
        return { rows: [row] }
      }

      // ── PUT dynamic update ─────────────────────────────────────────
      if (s.startsWith("UPDATE schedules SET") && s.includes("RETURNING *") && !s.startsWith("UPDATE schedules SET enabled")) {
        const id = params[params.length - 1] as string
        const row = db.schedules.find((x) => x.id === id)
        if (!row) return { rows: [] }
        const setPart = s.substring(s.indexOf("SET") + 3, s.indexOf("WHERE"))
        for (const frag of setPart.split(",")) {
          const m = frag.trim().match(/^(\w+) = \$(\d+)$/)
          if (m) (row as unknown as Record<string, unknown>)[m[1]] = params[parseInt(m[2], 10) - 1]
        }
        return { rows: [row] }
      }

      // ── enable / disable ───────────────────────────────────────────
      if (s.startsWith("UPDATE schedules SET enabled = true, updated_at = NOW() WHERE id = $1 RETURNING *")) {
        const [id] = params as [string]
        const row = db.schedules.find((x) => x.id === id)
        if (!row) return { rows: [] }
        row.enabled = true
        return { rows: [row] }
      }
      if (s.startsWith("UPDATE schedules SET enabled = false, updated_at = NOW() WHERE id = $1 RETURNING *")) {
        const [id] = params as [string]
        const row = db.schedules.find((x) => x.id === id)
        if (!row) return { rows: [] }
        row.enabled = false
        return { rows: [row] }
      }

      // ── deletes ────────────────────────────────────────────────────
      if (s.startsWith("DELETE FROM schedules WHERE id = $1")) {
        const [id] = params as [string]
        const before = db.schedules.length
        db.schedules = db.schedules.filter((x) => x.id !== id)
        return { rows: [], rowCount: before - db.schedules.length }
      }
      if (s.startsWith("DELETE FROM conversations WHERE id = $1")) {
        const [id] = params as [string]
        db.conversations = db.conversations.filter((c) => c.id !== id)
        return { rows: [], rowCount: 1 }
      }

      return { rows: [] }
    },
  },
})

// schedules.js - statically imported by the route. validateCron is
// kept under our control here (so create/put cron branches are
// deterministic without leaning on real cron-parser quirks);
// syncSchedule / removeRepeatable / runScheduledTask are recorded.
mock.module("../lib/schedules.js", {
  namedExports: {
    syncSchedule: async (id: string) => { db.synced.push(id) },
    removeRepeatable: async (id: string) => { db.removedRepeatable.push(id) },
    runScheduledTask: async (id: string) => {
      const row = db.schedules.find((x) => x.id === id)
      if (!row) throw new Error("Schedule not found")
      if (!row.enabled) throw new Error("Schedule disabled")
      return `task-${id}`
    },
    validateCron: (cron: string) => (cron === "BAD CRON" ? "invalid cron expression" : null),
  },
})

// system-schedules.js - statically imported by the route. Each fn
// throws the "Unknown system job" sentinel for an unknown id so the
// 404 mapping branch is exercised.
mock.module("../lib/system-schedules.js", {
  namedExports: {
    listSystemJobs: async () => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom system") }
      return [{ jobId: "weekly-report", name: "Weekly Report", scheduled: true }]
    },
    runSystemJobNow: async (jobId: string) => {
      if (jobId === "ghost") throw new Error(`Unknown system job '${jobId}'`)
      if (jobId === "explode") throw new Error("redis down")
      return { ok: true }
    },
    getSystemJobLogs: async (jobId: string, limit: number) => {
      if (jobId === "ghost") throw new Error(`Unknown system job '${jobId}'`)
      return [{ id: "log-1", level: "info", message: "ran", created_at: "2026-05-02T00:00:00Z", limit }]
    },
    rearmSystemJob: async (jobId: string) => {
      if (jobId === "ghost") throw new Error(`Unknown system job '${jobId}'`)
      return { ok: true }
    },
  },
})

// model-validation.js - dynamically imported inside /generate-from-prompt
// when a non-default, non-"auto" model override is supplied.
mock.module("../lib/model-validation.js", {
  namedExports: {
    validateModelForExecution: async (modelName: string) =>
      db.modelValidationOk
        ? { ok: true, name: modelName, provider: "anthropic", litellm_model: modelName }
        : { ok: false, reason: "disabled", message: `${modelName} is disabled`, details: { category: "x" } },
  },
})

// llm.js - dynamically imported inside /generate-from-prompt. Returns a
// JSON string body the route then parses; the `bad-json` description
// flips it to a non-JSON reply so the 502 branch is reachable.
mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (messages: Array<{ role: string; content: string }>) => {
      const userTurn = messages.find((m) => m.role === "user")?.content ?? ""
      if (userTurn.includes("bad-json")) {
        return { content: "this is not json at all", model: "claude-haiku" }
      }
      if (userTurn.includes("fenced")) {
        return { content: '```json\n{"name":"Fenced","description":"d","cron":"0 9 * * *","timezone":"America/Los_Angeles","prompt":"p"}\n```', model: "claude-haiku" }
      }
      if (userTurn.includes("badcron")) {
        return { content: '{"name":"Bad","description":"d","cron":"BAD CRON","timezone":"America/Los_Angeles","prompt":"p"}', model: "claude-haiku" }
      }
      return { content: '{"name":"Generated","description":"d","cron":"0 8 * * *","timezone":"America/Los_Angeles","prompt":"the prompt"}', model: "claude-haiku" }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const schedules = (await import(`../routes/schedules.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(schedules)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.schedules = []; db.tasks = []; db.conversations = []
  db.assistants = []; db.projects = []
  db.synced = []; db.removedRepeatable = []; db.convSeq = 0
  db.throwNext = false; db.modelValidationOk = true
}

const ID = "11111111-1111-4111-8111-111111111111"
const ID2 = "22222222-2222-4222-8222-222222222222"
const BAD = "not-a-uuid"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── GET /v1/schedules/system ──────────────────────────────────────────────────
test("GET /v1/schedules/system - lists system jobs", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/system`)
    assert.equal(res.status, 200)
    const body = await res.json() as { jobs: Array<{ jobId: string }> }
    assert.equal(body.jobs.length, 1)
    assert.equal(body.jobs[0].jobId, "weekly-report")
  } finally { await close() }
})

test("GET /v1/schedules/system - error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/system`)).status, 500) } finally { await close() }
})

// ── POST /v1/schedules/system/:jobId/run-now ─────────────────────────────────
test("POST /v1/schedules/system/:jobId/run-now - success → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/system/weekly-report/run-now`, { method: "POST" })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
  } finally { await close() }
})

test("POST /v1/schedules/system/:jobId/run-now - unknown job → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/system/ghost/run-now`, { method: "POST" })
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("POST /v1/schedules/system/:jobId/run-now - other error → 500", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/system/explode/run-now`, { method: "POST" })
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── GET /v1/schedules/system/:jobId/logs ─────────────────────────────────────
test("GET /v1/schedules/system/:jobId/logs - success with limit param", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/system/weekly-report/logs?limit=5`)
    assert.equal(res.status, 200)
    const body = await res.json() as { entries: Array<{ limit: number }> }
    assert.equal(body.entries[0].limit, 5)
  } finally { await close() }
})

test("GET /v1/schedules/system/:jobId/logs - default limit when unparseable", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/system/weekly-report/logs?limit=abc`)
    assert.equal(res.status, 200)
    const body = await res.json() as { entries: Array<{ limit: number }> }
    assert.equal(body.entries[0].limit, 20)
  } finally { await close() }
})

test("GET /v1/schedules/system/:jobId/logs - unknown job → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/system/ghost/logs`)).status, 404) } finally { await close() }
})

// ── POST /v1/schedules/system/:jobId/rearm ───────────────────────────────────
test("POST /v1/schedules/system/:jobId/rearm - success → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/system/weekly-report/rearm`, { method: "POST" })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { ok: true })
  } finally { await close() }
})

test("POST /v1/schedules/system/:jobId/rearm - unknown job → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/system/ghost/rearm`, { method: "POST" })).status, 404) } finally { await close() }
})

// ── POST /v1/schedules/generate-from-prompt ──────────────────────────────────
test("POST /v1/schedules/generate-from-prompt - missing description → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/generate-from-prompt`, j({}))).status, 400) } finally { await close() }
})

test("POST /v1/schedules/generate-from-prompt - description too long → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/generate-from-prompt`, j({ description: "x".repeat(2001) }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/schedules/generate-from-prompt - success with default model → draft", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/generate-from-prompt`, j({ description: "summarize my calendar" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { draft: { name: string; cron: string }; cron_valid: boolean; model_used: string }
    assert.equal(body.draft.name, "Generated")
    assert.equal(body.draft.cron, "0 8 * * *")
    assert.equal(body.cron_valid, true)
    assert.equal(body.model_used, "claude-haiku")
  } finally { await close() }
})

test("POST /v1/schedules/generate-from-prompt - model override validated then used", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/generate-from-prompt`, j({ description: "weekly report", model: "claude-opus", default_timezone: "UTC" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { draft: { timezone: string }; cron_valid: boolean }
    assert.equal(body.cron_valid, true)
  } finally { await close() }
})

test("POST /v1/schedules/generate-from-prompt - rejected model override → 400", async () => {
  reset()
  db.modelValidationOk = false
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/generate-from-prompt`, j({ description: "x", model: "claude-opus" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string; reason: string }
    assert.equal(body.reason, "disabled")
  } finally { await close() }
})

test("POST /v1/schedules/generate-from-prompt - fenced JSON is stripped + parsed", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/generate-from-prompt`, j({ description: "fenced please" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { draft: { name: string }; cron_valid: boolean }
    assert.equal(body.draft.name, "Fenced")
    assert.equal(body.cron_valid, true)
  } finally { await close() }
})

test("POST /v1/schedules/generate-from-prompt - non-JSON output → 502", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/generate-from-prompt`, j({ description: "bad-json output" }))
    assert.equal(res.status, 502)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("did not return valid JSON"))
  } finally { await close() }
})

test("POST /v1/schedules/generate-from-prompt - generated cron invalid → cron_valid false", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/generate-from-prompt`, j({ description: "badcron please" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { cron_valid: boolean; cron_error: string | null }
    assert.equal(body.cron_valid, false)
    assert.ok(body.cron_error)
  } finally { await close() }
})

// ── GET /v1/schedules ─────────────────────────────────────────────────────────
test("GET /v1/schedules - lists all + enabled/disabled filters", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID, enabled: true }), makeSchedule({ id: ID2, name: "B", enabled: false }))
  const { baseUrl, close } = await startApp()
  try {
    const all = await (await fetch(`${baseUrl}/v1/schedules`)).json() as { schedules: unknown[] }
    assert.equal(all.schedules.length, 2)
    const on = await (await fetch(`${baseUrl}/v1/schedules?enabled=true`)).json() as { schedules: unknown[] }
    assert.equal(on.schedules.length, 1)
    const off = await (await fetch(`${baseUrl}/v1/schedules?enabled=false`)).json() as { schedules: unknown[] }
    assert.equal(off.schedules.length, 1)
  } finally { await close() }
})

test("GET /v1/schedules - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules`)).status, 500) } finally { await close() }
})

// ── POST /v1/schedules/preview-cron ──────────────────────────────────────────
test("POST /v1/schedules/preview-cron - missing cron → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/preview-cron`, j({}))).status, 400) } finally { await close() }
})

test("POST /v1/schedules/preview-cron - valid cron returns 5 occurrences", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/preview-cron`, j({ cron: "0 8 * * *", timezone: "America/Los_Angeles" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { next: string[] }
    assert.equal(body.next.length, 5)
  } finally { await close() }
})

test("POST /v1/schedules/preview-cron - invalid cron → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/preview-cron`, j({ cron: "not a cron" }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

// ── GET /v1/schedules/:id ─────────────────────────────────────────────────────
test("GET /v1/schedules/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${BAD}`)).status, 400) } finally { await close() }
})

test("GET /v1/schedules/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${ID}`)).status, 404) } finally { await close() }
})

test("GET /v1/schedules/:id - success with recent runs", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID }))
  db.tasks.push({ id: "t-1", schedule_id: ID, status: "completed", created_at: "2026-05-02T00:00:00Z", completed_at: "2026-05-02T00:01:00Z", error_details: null })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { schedule: { id: string }; recent_runs: unknown[] }
    assert.equal(body.schedule.id, ID)
    assert.equal(body.recent_runs.length, 1)
  } finally { await close() }
})

test("GET /v1/schedules/:id - db error → 500", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${ID}`)).status, 500) } finally { await close() }
})

// ── POST /v1/schedules ────────────────────────────────────────────────────────
test("POST /v1/schedules - missing name → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules`, j({ cron: "0 8 * * *", prompt: "p" }))).status, 400) } finally { await close() }
})

test("POST /v1/schedules - bad description type → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules`, j({ name: "N", cron: "0 8 * * *", prompt: "p", description: 123 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/schedules - invalid cron → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules`, j({ name: "N", cron: "BAD CRON", prompt: "p" }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/schedules - assistant_id not found → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules`, j({ name: "N", cron: "0 8 * * *", prompt: "p", assistant_id: ID }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/schedules - project_id not found → 400", async () => {
  reset()
  db.assistants.push({ id: ID, enabled: true })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules`, j({ name: "N", cron: "0 8 * * *", prompt: "p", assistant_id: ID, project_id: ID2 }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/schedules - success → 201 (inserts + syncs)", async () => {
  reset()
  db.assistants.push({ id: ID, enabled: true })
  db.projects.push({ id: ID2 })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules`, j({
      name: "My Schedule", description: "d", cron: "0 8 * * *", prompt: "fire this",
      assistant_id: ID, project_id: ID2, enabled: true,
    }))
    assert.equal(res.status, 201)
    const body = await res.json() as { name: string; conversation_id: string }
    assert.equal(body.name, "My Schedule")
    assert.equal(db.schedules.length, 1)
    assert.equal(db.conversations.length, 1)
    assert.equal(db.synced.length, 1)
  } finally { await close() }
})

test("POST /v1/schedules - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules`, j({ name: "N", cron: "0 8 * * *", prompt: "p" }))).status, 500) } finally { await close() }
})

// ── PUT /v1/schedules/:id ─────────────────────────────────────────────────────
test("PUT /v1/schedules/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${BAD}`, j({ name: "x" }, "PUT"))).status, 400) } finally { await close() }
})

test("PUT /v1/schedules/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${ID}`, j({ name: "x" }, "PUT"))).status, 404) } finally { await close() }
})

test("PUT /v1/schedules/:id - validation error → 400", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/${ID}`, j({ name: "" }, "PUT"))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("PUT /v1/schedules/:id - invalid cron → 400", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/${ID}`, j({ cron: "BAD CRON" }, "PUT"))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("PUT /v1/schedules/:id - assistant not found → 400", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/${ID}`, j({ assistant_id: ID2 }, "PUT"))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("PUT /v1/schedules/:id - project not found → 400", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/${ID}`, j({ project_id: ID2 }, "PUT"))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("PUT /v1/schedules/:id - no updatable fields returns existing", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID, name: "Stay" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/${ID}`, j({ id: ID, created_at: "x", run_count: 99 }, "PUT"))
    assert.equal(res.status, 200)
    const body = await res.json() as { name: string }
    assert.equal(body.name, "Stay")
    assert.equal(db.synced.length, 0)
  } finally { await close() }
})

test("PUT /v1/schedules/:id - updates fields + syncs → 200", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID, name: "Old", enabled: true }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/${ID}`, j({ name: "New", enabled: false }, "PUT"))
    assert.equal(res.status, 200)
    assert.equal(db.schedules[0].name, "New")
    assert.equal(db.schedules[0].enabled, false)
    assert.equal(db.synced.length, 1)
  } finally { await close() }
})

test("PUT /v1/schedules/:id - db error → 500", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${ID}`, j({ name: "x" }, "PUT"))).status, 500) } finally { await close() }
})

// ── DELETE /v1/schedules/:id ──────────────────────────────────────────────────
test("DELETE /v1/schedules/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${BAD}`, { method: "DELETE" })).status, 400) } finally { await close() }
})

test("DELETE /v1/schedules/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${ID}`, { method: "DELETE" })).status, 404) } finally { await close() }
})

test("DELETE /v1/schedules/:id - success removes repeatable + conversation", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID, conversation_id: "conv-x" }))
  db.conversations.push({ id: "conv-x", title: "Schedule: Daily" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/${ID}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    const body = await res.json() as { deleted: boolean; id: string }
    assert.equal(body.deleted, true)
    assert.equal(body.id, ID)
    assert.equal(db.schedules.length, 0)
    assert.deepEqual(db.removedRepeatable, [ID])
    assert.equal(db.conversations.length, 0)
  } finally { await close() }
})

test("DELETE /v1/schedules/:id - success with null conversation skips cleanup", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID, conversation_id: null }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/${ID}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    assert.equal(db.schedules.length, 0)
  } finally { await close() }
})

test("DELETE /v1/schedules/:id - db error → 500", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID }))
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${ID}`, { method: "DELETE" })).status, 500) } finally { await close() }
})

// ── POST /v1/schedules/:id/enable ─────────────────────────────────────────────
test("POST /v1/schedules/:id/enable - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${BAD}/enable`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/schedules/:id/enable - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${ID}/enable`, { method: "POST" })).status, 404) } finally { await close() }
})

test("POST /v1/schedules/:id/enable - success → 200", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID, enabled: false }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/${ID}/enable`, { method: "POST" })
    assert.equal(res.status, 200)
    assert.equal(db.schedules[0].enabled, true)
    assert.equal(db.synced.length, 1)
  } finally { await close() }
})

test("POST /v1/schedules/:id/enable - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${ID}/enable`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── POST /v1/schedules/:id/disable ────────────────────────────────────────────
test("POST /v1/schedules/:id/disable - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${BAD}/disable`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/schedules/:id/disable - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${ID}/disable`, { method: "POST" })).status, 404) } finally { await close() }
})

test("POST /v1/schedules/:id/disable - success → 200", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID, enabled: true }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/${ID}/disable`, { method: "POST" })
    assert.equal(res.status, 200)
    assert.equal(db.schedules[0].enabled, false)
    assert.equal(db.synced.length, 1)
  } finally { await close() }
})

test("POST /v1/schedules/:id/disable - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${ID}/disable`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── POST /v1/schedules/:id/run-now ────────────────────────────────────────────
test("POST /v1/schedules/:id/run-now - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${BAD}/run-now`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/schedules/:id/run-now - schedule not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${ID}/run-now`, { method: "POST" })).status, 404) } finally { await close() }
})

test("POST /v1/schedules/:id/run-now - disabled schedule → 400", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID, enabled: false }))
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/schedules/${ID}/run-now`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/schedules/:id/run-now - success → 200 with task_id", async () => {
  reset()
  db.schedules.push(makeSchedule({ id: ID, enabled: true }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/schedules/${ID}/run-now`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { ok: boolean; task_id: string }
    assert.equal(body.ok, true)
    assert.equal(body.task_id, `task-${ID}`)
  } finally { await close() }
})
