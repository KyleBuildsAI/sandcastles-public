/**
 * Synthesizer route tests (services/api/src/routes/synthesizer.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. The route
 * delegates all persistence to two sub-service modules
 * (synthesizer/draft.js + synthesizer/project-draft.js) and to llm.js
 * for the /reflect critique, so those are mocked here as in-memory
 * call-sink fakes. db.js is mocked for harness parity (the route never
 * touches it directly once the sub-services are stubbed). The REAL
 * validation.js (UUID_REGEX) is kept so the 400-on-bad-uuid branches
 * are exercised live.
 *
 * Error semantics worth noting (verified against source):
 *   - GET endpoints map a thrown error to 500.
 *   - approve/reject endpoints map a thrown error to 400 (not 500) -
 *     they treat the sub-service throw as a state-machine rejection.
 *   - /reflect maps a thrown error to 500 and a null candidate to 404.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

interface WorkflowCandidate {
  id: string
  source_prompt: string
  summary: string
  proposed_name: string
  nodes: unknown[]
  edges: unknown[]
  gap_report: unknown[]
  status: string
}

interface ProjectCandidate {
  id: string
  source_prompt: string
  summary: string
  proposed_name: string
  proposed_goals: string[]
  memory_seed: unknown[]
  child_workflow_candidate_ids: string[]
  recommended_skill_slugs: string[]
  proposed_folder_path: string | null
  gap_report: unknown[]
  status: string
}

function makeWorkflowCandidate(over: Partial<WorkflowCandidate> = {}): WorkflowCandidate {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    source_prompt: "build me a thing",
    summary: "a workflow that does the thing",
    proposed_name: "Thing Doer",
    nodes: [{ id: "n1" }],
    edges: [{ from: "n1", to: "n2" }],
    gap_report: [],
    status: "pending_approval",
    ...over,
  }
}

function makeProjectCandidate(over: Partial<ProjectCandidate> = {}): ProjectCandidate {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    source_prompt: "build me a project",
    summary: "a project bundling several workflows",
    proposed_name: "Big Project",
    proposed_goals: ["goal a", "goal b"],
    memory_seed: [{ subject: "s", predicate: "p", object: "o" }],
    child_workflow_candidate_ids: ["33333333-3333-4333-8333-333333333333"],
    recommended_skill_slugs: ["research"],
    proposed_folder_path: "projects/big",
    gap_report: [],
    status: "pending_approval",
    ...over,
  }
}

const db = {
  workflowCandidates: [] as WorkflowCandidate[],
  projectCandidates: [] as ProjectCandidate[],
  // call sinks
  approvedWorkflows: [] as string[],
  rejectedWorkflows: [] as Array<{ id: string; reason: string | undefined }>,
  approvedProjects: [] as string[],
  rejectedProjects: [] as Array<{ id: string; reason: string | undefined }>,
  reflectCalls: [] as Array<{ model: string; system: string; user: string }>,
  // toggles
  throwNext: false,
  llmThrows: false,
}

// db.js - never reached through the route once the sub-services are
// mocked, but stubbed for harness parity (an INSERT/SELECT slipping
// through would otherwise hit a real pool).
mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      void sql
      return { rows: [] }
    },
  },
})

// synthesizer/draft.js - workflow candidate store.
mock.module("../lib/synthesizer/draft.js", {
  namedExports: {
    listPendingCandidates: async () => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      return db.workflowCandidates.filter((c) => c.status === "pending_approval")
    },
    getWorkflowCandidate: async (id: string) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      return db.workflowCandidates.find((c) => c.id === id) ?? null
    },
    approveWorkflowCandidate: async (id: string) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const cand = db.workflowCandidates.find((c) => c.id === id)
      if (!cand) throw new Error(`workflow_candidate ${id} not found`)
      cand.status = "approved"
      db.approvedWorkflows.push(id)
      return { workflow_id: `wf-${id}` }
    },
    rejectWorkflowCandidate: async (id: string, reason?: string) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const cand = db.workflowCandidates.find((c) => c.id === id)
      if (!cand) throw new Error(`workflow_candidate ${id} not found`)
      cand.status = "rejected"
      db.rejectedWorkflows.push({ id, reason })
    },
  },
})

// synthesizer/project-draft.js - project candidate store.
mock.module("../lib/synthesizer/project-draft.js", {
  namedExports: {
    listPendingProjectCandidates: async () => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      return db.projectCandidates.filter((c) => c.status === "pending_approval")
    },
    getProjectCandidate: async (id: string) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      return db.projectCandidates.find((c) => c.id === id) ?? null
    },
    approveProjectCandidate: async (id: string) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const cand = db.projectCandidates.find((c) => c.id === id)
      if (!cand) throw new Error(`project_candidate ${id} not found`)
      cand.status = "approved"
      db.approvedProjects.push(id)
      return { project_id: `proj-${id}`, approved_workflow_ids: [`wf-child-${id}`] }
    },
    rejectProjectCandidate: async (id: string, reason?: string) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const cand = db.projectCandidates.find((c) => c.id === id)
      if (!cand) throw new Error(`project_candidate ${id} not found`)
      cand.status = "rejected"
      db.rejectedProjects.push({ id, reason })
    },
  },
})

// llm.js - statically imported by the route (chatCompletion drives the
// /reflect critique). Records the call and returns a synthetic critique.
mock.module("../lib/llm.js", {
  namedExports: {
    chatCompletion: async (
      messages: Array<{ role: string; content: string }>,
      model: string,
    ) => {
      if (db.llmThrows) throw new Error("llm down")
      db.reflectCalls.push({
        model,
        system: messages.find((m) => m.role === "system")?.content ?? "",
        user: messages.find((m) => m.role === "user")?.content ?? "",
      })
      return { content: "- concern one\nRecommendation: approve - looks fine", model: "claude-sonnet-4-6", cost_usd: 0.0042 }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const synthesizer = (await import(`../routes/synthesizer.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(synthesizer)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.workflowCandidates = []; db.projectCandidates = []
  db.approvedWorkflows = []; db.rejectedWorkflows = []
  db.approvedProjects = []; db.rejectedProjects = []
  db.reflectCalls = []
  db.throwNext = false; db.llmThrows = false
}

const WF_ID = "11111111-1111-4111-8111-111111111111"
const PROJ_ID = "22222222-2222-4222-8222-222222222222"
const MISSING = "99999999-9999-4999-8999-999999999999"
const BAD = "not-a-uuid"
const j = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── GET /v1/synthesizer/candidates ───────────────────────────────────────────
test("GET /v1/synthesizer/candidates - lists pending", async () => {
  reset()
  db.workflowCandidates.push(makeWorkflowCandidate({ id: WF_ID }), makeWorkflowCandidate({ id: MISSING, status: "rejected" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/synthesizer/candidates`)
    assert.equal(res.status, 200)
    const body = await res.json() as { candidates: Array<{ id: string }> }
    assert.equal(body.candidates.length, 1)
    assert.equal(body.candidates[0].id, WF_ID)
  } finally { await close() }
})

test("GET /v1/synthesizer/candidates - error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/candidates`)).status, 500) } finally { await close() }
})

// ── GET /v1/synthesizer/candidates/:id ───────────────────────────────────────
test("GET /v1/synthesizer/candidates/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/candidates/${BAD}`)).status, 400) } finally { await close() }
})

test("GET /v1/synthesizer/candidates/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/candidates/${MISSING}`)).status, 404) } finally { await close() }
})

test("GET /v1/synthesizer/candidates/:id - success → 200", async () => {
  reset()
  db.workflowCandidates.push(makeWorkflowCandidate({ id: WF_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/synthesizer/candidates/${WF_ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { candidate: { id: string; proposed_name: string } }
    assert.equal(body.candidate.id, WF_ID)
    assert.equal(body.candidate.proposed_name, "Thing Doer")
  } finally { await close() }
})

test("GET /v1/synthesizer/candidates/:id - error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/candidates/${WF_ID}`)).status, 500) } finally { await close() }
})

// ── POST /v1/synthesizer/candidates/:id/approve ──────────────────────────────
test("POST /v1/synthesizer/candidates/:id/approve - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/candidates/${BAD}/approve`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/synthesizer/candidates/:id/approve - success → 200 with workflow_id", async () => {
  reset()
  db.workflowCandidates.push(makeWorkflowCandidate({ id: WF_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/synthesizer/candidates/${WF_ID}/approve`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { approved: boolean; workflow_id: string }
    assert.equal(body.approved, true)
    assert.equal(body.workflow_id, `wf-${WF_ID}`)
    assert.deepEqual(db.approvedWorkflows, [WF_ID])
    assert.equal(db.workflowCandidates[0].status, "approved")
  } finally { await close() }
})

test("POST /v1/synthesizer/candidates/:id/approve - sub-service throws → 400", async () => {
  reset()
  // No candidate present → approveWorkflowCandidate throws "not found",
  // which this handler maps to 400 (not 404/500).
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/synthesizer/candidates/${MISSING}/approve`, { method: "POST" })
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("not found"))
  } finally { await close() }
})

// ── POST /v1/synthesizer/candidates/:id/reject ───────────────────────────────
test("POST /v1/synthesizer/candidates/:id/reject - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/candidates/${BAD}/reject`, j({ reason: "x" }))).status, 400) } finally { await close() }
})

test("POST /v1/synthesizer/candidates/:id/reject - success → 200 (passes reason)", async () => {
  reset()
  db.workflowCandidates.push(makeWorkflowCandidate({ id: WF_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/synthesizer/candidates/${WF_ID}/reject`, j({ reason: "too costly" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { rejected: boolean }
    assert.equal(body.rejected, true)
    assert.deepEqual(db.rejectedWorkflows, [{ id: WF_ID, reason: "too costly" }])
    assert.equal(db.workflowCandidates[0].status, "rejected")
  } finally { await close() }
})

test("POST /v1/synthesizer/candidates/:id/reject - no body uses undefined reason", async () => {
  reset()
  db.workflowCandidates.push(makeWorkflowCandidate({ id: WF_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/synthesizer/candidates/${WF_ID}/reject`, { method: "POST" })
    assert.equal(res.status, 200)
    assert.deepEqual(db.rejectedWorkflows, [{ id: WF_ID, reason: undefined }])
  } finally { await close() }
})

test("POST /v1/synthesizer/candidates/:id/reject - sub-service throws → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/candidates/${MISSING}/reject`, j({ reason: "x" }))).status, 400) } finally { await close() }
})

// ── POST /v1/synthesizer/candidates/:id/reflect ──────────────────────────────
test("POST /v1/synthesizer/candidates/:id/reflect - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/candidates/${BAD}/reflect`, j({}))).status, 400) } finally { await close() }
})

test("POST /v1/synthesizer/candidates/:id/reflect - candidate not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/candidates/${MISSING}/reflect`, j({}))).status, 404) } finally { await close() }
})

test("POST /v1/synthesizer/candidates/:id/reflect - workflow kind → 200 critique", async () => {
  reset()
  db.workflowCandidates.push(makeWorkflowCandidate({ id: WF_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/synthesizer/candidates/${WF_ID}/reflect`, j({}))
    assert.equal(res.status, 200)
    const body = await res.json() as { critique: string; model: string; cost_usd: number }
    assert.ok(body.critique.includes("Recommendation"))
    assert.equal(body.model, "claude-sonnet-4-6")
    assert.equal(body.cost_usd, 0.0042)
    assert.equal(db.reflectCalls.length, 1)
    assert.equal(db.reflectCalls[0].model, "claude-sonnet-4-6")
    // workflow kind embeds nodes/edges in the user message JSON
    const u = JSON.parse(db.reflectCalls[0].user) as { kind: string; nodes: unknown[] }
    assert.equal(u.kind, "workflow")
    assert.ok(Array.isArray(u.nodes))
  } finally { await close() }
})

test("POST /v1/synthesizer/candidates/:id/reflect - project kind reads project store", async () => {
  reset()
  db.projectCandidates.push(makeProjectCandidate({ id: PROJ_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/synthesizer/candidates/${PROJ_ID}/reflect`, j({ kind: "project" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { critique: string }
    assert.ok(body.critique.length > 0)
    const u = JSON.parse(db.reflectCalls[0].user) as { kind: string; child_workflow_count: number; goals: string[] }
    assert.equal(u.kind, "project")
    assert.equal(u.child_workflow_count, 1)
    assert.deepEqual(u.goals, ["goal a", "goal b"])
  } finally { await close() }
})

test("POST /v1/synthesizer/candidates/:id/reflect - llm throws → 500", async () => {
  reset()
  db.workflowCandidates.push(makeWorkflowCandidate({ id: WF_ID }))
  db.llmThrows = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/candidates/${WF_ID}/reflect`, j({}))).status, 500) } finally { await close() }
})

// ── GET /v1/synthesizer/project-candidates ───────────────────────────────────
test("GET /v1/synthesizer/project-candidates - lists pending", async () => {
  reset()
  db.projectCandidates.push(makeProjectCandidate({ id: PROJ_ID }), makeProjectCandidate({ id: MISSING, status: "approved" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/synthesizer/project-candidates`)
    assert.equal(res.status, 200)
    const body = await res.json() as { candidates: Array<{ id: string }> }
    assert.equal(body.candidates.length, 1)
    assert.equal(body.candidates[0].id, PROJ_ID)
  } finally { await close() }
})

test("GET /v1/synthesizer/project-candidates - error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/project-candidates`)).status, 500) } finally { await close() }
})

// ── GET /v1/synthesizer/project-candidates/:id ───────────────────────────────
test("GET /v1/synthesizer/project-candidates/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/project-candidates/${BAD}`)).status, 400) } finally { await close() }
})

test("GET /v1/synthesizer/project-candidates/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/project-candidates/${MISSING}`)).status, 404) } finally { await close() }
})

test("GET /v1/synthesizer/project-candidates/:id - success → 200", async () => {
  reset()
  db.projectCandidates.push(makeProjectCandidate({ id: PROJ_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/synthesizer/project-candidates/${PROJ_ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { candidate: { id: string; proposed_name: string } }
    assert.equal(body.candidate.id, PROJ_ID)
    assert.equal(body.candidate.proposed_name, "Big Project")
  } finally { await close() }
})

test("GET /v1/synthesizer/project-candidates/:id - error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/project-candidates/${PROJ_ID}`)).status, 500) } finally { await close() }
})

// ── POST /v1/synthesizer/project-candidates/:id/approve ──────────────────────
test("POST /v1/synthesizer/project-candidates/:id/approve - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/project-candidates/${BAD}/approve`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/synthesizer/project-candidates/:id/approve - success → 200 with ids", async () => {
  reset()
  db.projectCandidates.push(makeProjectCandidate({ id: PROJ_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/synthesizer/project-candidates/${PROJ_ID}/approve`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { approved: boolean; project_id: string; approved_workflow_ids: string[] }
    assert.equal(body.approved, true)
    assert.equal(body.project_id, `proj-${PROJ_ID}`)
    assert.deepEqual(body.approved_workflow_ids, [`wf-child-${PROJ_ID}`])
    assert.deepEqual(db.approvedProjects, [PROJ_ID])
    assert.equal(db.projectCandidates[0].status, "approved")
  } finally { await close() }
})

test("POST /v1/synthesizer/project-candidates/:id/approve - sub-service throws → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/synthesizer/project-candidates/${MISSING}/approve`, { method: "POST" })
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("not found"))
  } finally { await close() }
})

// ── POST /v1/synthesizer/project-candidates/:id/reject ───────────────────────
test("POST /v1/synthesizer/project-candidates/:id/reject - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/project-candidates/${BAD}/reject`, j({ reason: "x" }))).status, 400) } finally { await close() }
})

test("POST /v1/synthesizer/project-candidates/:id/reject - success → 200 (passes reason)", async () => {
  reset()
  db.projectCandidates.push(makeProjectCandidate({ id: PROJ_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/synthesizer/project-candidates/${PROJ_ID}/reject`, j({ reason: "scope creep" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { rejected: boolean }
    assert.equal(body.rejected, true)
    assert.deepEqual(db.rejectedProjects, [{ id: PROJ_ID, reason: "scope creep" }])
    assert.equal(db.projectCandidates[0].status, "rejected")
  } finally { await close() }
})

test("POST /v1/synthesizer/project-candidates/:id/reject - sub-service throws → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/synthesizer/project-candidates/${MISSING}/reject`, j({ reason: "x" }))).status, 400) } finally { await close() }
})
