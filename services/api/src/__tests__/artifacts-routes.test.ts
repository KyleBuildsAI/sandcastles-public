/**
 * Artifacts route tests (services/api/src/routes/artifacts.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake) and lib/messages.js (the dynamically
 * imported insertMessage used by /from-action). Uses the REAL
 * lib/validation.js, lib/artifacts/classify.js and
 * lib/artifacts/exporters.js (all pure) so UUID_REGEX, classifyArtifact,
 * mimeForArtifact and the export renderers are exercised for free.
 *
 * The save-to-project / export(persist) / audio endpoints write real
 * files. Project folder_path values are pointed at an os.tmpdir() sandbox
 * so the route's real mkdir/writeFile/stat/readFile calls stay hermetic.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"
import { mkdtempSync, writeFileSync, existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Sandbox project folder - real fs writes from the route land here.
const PROJECT_DIR = mkdtempSync(join(tmpdir(), "sandy-artifacts-"))

// ── Row shape ────────────────────────────────────────────────────────────────
interface Row {
  id: string
  conversation_id: string
  message_id: string | null
  project_id: string | null
  parent_folder_id: string | null
  title: string
  file_path: string | null
  content: string | null
  structured_data: unknown
  source_file_path: string | null
  artifact_type: string
  mime_type: string | null
  renderer_type: string
  file_extension: string | null
  export_paths: Record<string, string>
  is_previewable: boolean
  is_editable: boolean
  auto_open_preference: string
  is_saved_to_chat: boolean
  is_saved_to_project: boolean
  autosave_enabled: boolean
  last_saved_at: string | null
  status: string
  error_message: string | null
  version: number
  parent_artifact_id: string | null
  version_note: string | null
  created_by: string
  created_at: string
  updated_at: string
}

interface ProjectRow {
  id: string
  folder_path: string | null
}

function makeArtifact(over: Partial<Row> = {}): Row {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    conversation_id: "22222222-2222-4222-8222-222222222222",
    message_id: null,
    project_id: null,
    parent_folder_id: null,
    title: "My Artifact",
    file_path: null,
    content: "hello",
    structured_data: null,
    source_file_path: null,
    artifact_type: "text",
    mime_type: "text/plain; charset=utf-8",
    renderer_type: "code",
    file_extension: null,
    export_paths: {},
    is_previewable: false,
    is_editable: true,
    auto_open_preference: "button",
    is_saved_to_chat: false,
    is_saved_to_project: false,
    autosave_enabled: false,
    last_saved_at: null,
    status: "ready",
    error_message: null,
    version: 1,
    parent_artifact_id: null,
    version_note: null,
    created_by: "agent",
    created_at: "2026-05-01T00:00:00Z",
    updated_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

const db = {
  artifacts: [] as Row[],
  projects: [] as ProjectRow[],
  conversations: [] as Array<{ id: string; title: string; project_id: string | null }>,
  insertedMessages: [] as Array<{ conversation_id: string; role: string; content: string }>,
  seq: 0,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── GET /v1/conversations/:id/artifacts ─────────────────────────
      if (s.startsWith("SELECT * FROM artifacts WHERE conversation_id = $1 AND status NOT IN")) {
        const [cid] = params as [string]
        const rows = db.artifacts
          .filter((a) => a.conversation_id === cid && a.status !== "superseded" && a.status !== "deleted")
          .sort((a, b) => b.created_at.localeCompare(a.created_at))
        return { rows }
      }

      // ── serve: artifact joined with project folder_path ─────────────
      if (s.startsWith("SELECT a.*, p.folder_path FROM artifacts a LEFT JOIN projects p")) {
        const [id] = params as [string]
        const a = db.artifacts.find((x) => x.id === id)
        if (!a) return { rows: [] }
        const proj = a.project_id ? db.projects.find((p) => p.id === a.project_id) : null
        return { rows: [{ ...a, folder_path: proj ? proj.folder_path : null }] }
      }

      // ── superseded-chain probe: next version by parent_artifact_id ───
      if (s.startsWith("SELECT * FROM artifacts WHERE parent_artifact_id = $1 ORDER BY version DESC LIMIT 1")) {
        const [pid] = params as [string]
        const kids = db.artifacts
          .filter((x) => x.parent_artifact_id === pid)
          .sort((a, b) => b.version - a.version)
        return { rows: kids.slice(0, 1) }
      }

      // ── exports list ────────────────────────────────────────────────
      if (s.startsWith("SELECT artifact_type, export_paths FROM artifacts WHERE id = $1")) {
        const [id] = params as [string]
        const a = db.artifacts.find((x) => x.id === id)
        return { rows: a ? [{ artifact_type: a.artifact_type, export_paths: a.export_paths }] : [] }
      }

      // ── single artifact by id (used by GET /:id, PATCH, save, export, audio) ──
      if (s.startsWith("SELECT * FROM artifacts WHERE id = $1")) {
        const [id] = params as [string]
        const a = db.artifacts.find((x) => x.id === id)
        return { rows: a ? [a] : [] }
      }

      // ── project folder_path lookup ──────────────────────────────────
      if (s.startsWith("SELECT folder_path FROM projects WHERE id = $1")) {
        const [id] = params as [string]
        const p = db.projects.find((x) => x.id === id)
        return { rows: p ? [{ folder_path: p.folder_path }] : [] }
      }

      // ── auto-create conversation (from-action) ──────────────────────
      if (s.startsWith("INSERT INTO conversations")) {
        const [title, project_id] = params as [string, string | null]
        const id = `conv-${++db.seq}`
        db.conversations.push({ id, title, project_id })
        return { rows: [{ id }] }
      }

      // ── INSERT new artifact (generic create, from-action, new version) ──
      if (s.startsWith("INSERT INTO artifacts")) {
        const id = `art-${++db.seq}`
        // The two INSERT shapes differ; detect the from-action shape by
        // its hard-coded autosave_enabled=true tail.
        if (s.includes("autosave_enabled") && s.includes("true,true,'auto','user','ready',true")) {
          const [conversation_id, message_id, project_id, title, content, structured_data,
            artifact_type, mime_type, renderer_type] =
            params as [string, string | null, string | null, string, string | null, string | null,
              string, string, string]
          const row = makeArtifact({
            id, conversation_id, message_id, project_id, title,
            content, structured_data, artifact_type, mime_type, renderer_type,
            is_previewable: true, is_editable: true, auto_open_preference: "auto",
            created_by: "user", status: "ready", autosave_enabled: true,
          })
          db.artifacts.push(row)
          return { rows: [row] }
        }
        if (s.includes("version, parent_artifact_id, version_note")) {
          // New-version INSERT from PATCH.
          const [conversation_id, message_id, project_id, title, file_path, content,
            artifact_type, mime_type, renderer_type, is_previewable, is_editable,
            auto_open_preference, created_by, version, parent_artifact_id, version_note] =
            params as [string, string | null, string | null, string, string | null, string | null,
              string, string | null, string, boolean, boolean, string, string, number, string, string | null]
          const row = makeArtifact({
            id, conversation_id, message_id, project_id, title, file_path, content,
            artifact_type, mime_type, renderer_type, is_previewable, is_editable,
            auto_open_preference, created_by, status: "ready", version,
            parent_artifact_id, version_note,
          })
          db.artifacts.push(row)
          return { rows: [row] }
        }
        // Generic create.
        const [conversation_id, message_id, project_id, title, file_path, content, structured_data,
          artifact_type, mime_type, renderer_type, is_previewable, is_editable,
          auto_open_preference, created_by] =
          params as [string, string | null, string | null, string, string | null, string | null,
            string | null, string, string | null, string, boolean, boolean, string, string]
        const row = makeArtifact({
          id, conversation_id, message_id, project_id, title, file_path, content, structured_data,
          artifact_type, mime_type, renderer_type, is_previewable, is_editable,
          auto_open_preference, created_by, status: "ready",
        })
        db.artifacts.push(row)
        return { rows: [row] }
      }

      // ── DELETE (soft) - UPDATE status='deleted' RETURNING id ─────────
      if (s.startsWith("UPDATE artifacts SET status = 'deleted'")) {
        const [id] = params as [string]
        const a = db.artifacts.find((x) => x.id === id)
        if (!a) return { rows: [], rowCount: 0 }
        a.status = "deleted"
        return { rows: [{ id: a.id }], rowCount: 1 }
      }

      // ── mark superseded (PATCH new-version path) ─────────────────────
      if (s.startsWith("UPDATE artifacts SET status = 'superseded'")) {
        const [id] = params as [string]
        const a = db.artifacts.find((x) => x.id === id)
        if (a) a.status = "superseded"
        return { rows: [] }
      }

      // ── export_paths update (export persist) ─────────────────────────
      if (s.startsWith("UPDATE artifacts SET export_paths = $1")) {
        const [exportPaths, id] = params as [string, string]
        const a = db.artifacts.find((x) => x.id === id)
        if (a) a.export_paths = JSON.parse(exportPaths) as Record<string, string>
        return { rows: [] }
      }

      // ── save-to-project update ───────────────────────────────────────
      if (s.startsWith("UPDATE artifacts SET project_id = $1, file_path = $2, file_extension = $3")) {
        const [project_id, file_path, file_extension] = params as [string, string, string]
        const id = params[params.length - 1] as string
        const a = db.artifacts.find((x) => x.id === id)
        if (!a) return { rows: [] }
        a.project_id = project_id
        a.file_path = file_path
        a.file_extension = file_extension
        a.is_saved_to_project = true
        return { rows: [a] }
      }

      // ── audio update: structured_data ────────────────────────────────
      if (s.startsWith("UPDATE artifacts SET structured_data = $1, last_saved_at = NOW(), updated_at = NOW()")) {
        const [structured_data] = params as [string]
        const id = params[params.length - 1] as string
        const a = db.artifacts.find((x) => x.id === id)
        if (!a) return { rows: [] }
        a.structured_data = JSON.parse(structured_data)
        return { rows: [a] }
      }

      // ── in-place PATCH update (workspace / metadata-only) ────────────
      if (s.startsWith("UPDATE artifacts SET") && s.includes("RETURNING *")) {
        const id = params[params.length - 1] as string
        const a = db.artifacts.find((x) => x.id === id)
        if (!a) return { rows: [] }
        const setPart = s.substring(s.indexOf("SET") + 3, s.lastIndexOf("WHERE"))
        for (const frag of setPart.split(",")) {
          const m = frag.trim().match(/^(\w+) = \$(\d+)$/)
          if (m) {
            const col = m[1]
            const val = params[parseInt(m[2], 10) - 1]
            ;(a as unknown as Record<string, unknown>)[col] =
              col === "structured_data" && typeof val === "string" ? JSON.parse(val) : val
          }
        }
        return { rows: [a] }
      }

      return { rows: [] }
    },
  },
})

// lib/messages.js - dynamically imported by /v1/artifacts/from-action.
mock.module("../lib/messages.js", {
  namedExports: {
    insertMessage: async (input: { conversation_id: string; role: string; content: string }) => {
      db.insertedMessages.push(input)
      return { id: `msg-${++db.seq}`, conversation_id: input.conversation_id, role: input.role, content: input.content }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const artifacts = (await import(`../routes/artifacts.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(artifacts)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.artifacts = []; db.projects = []; db.conversations = []; db.insertedMessages = []
  db.seq = 0; db.throwNext = false
}

const ART_ID = "11111111-1111-4111-8111-111111111111"
const CONV_ID = "22222222-2222-4222-8222-222222222222"
const PROJ_ID = "33333333-3333-4333-8333-333333333333"
const MSG_ID = "44444444-4444-4444-8444-444444444444"
const BAD = "not-a-uuid"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── GET /v1/conversations/:id/artifacts ──────────────────────────────────────
test("GET /v1/conversations/:id/artifacts - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/conversations/${BAD}/artifacts`)).status, 400)
  } finally { await close() }
})

test("GET /v1/conversations/:id/artifacts - lists non-deleted/superseded", async () => {
  reset()
  db.artifacts.push(
    makeArtifact({ id: ART_ID, conversation_id: CONV_ID, status: "ready", created_at: "2026-05-02T00:00:00Z" }),
    makeArtifact({ id: "a-2", conversation_id: CONV_ID, status: "deleted", created_at: "2026-05-03T00:00:00Z" }),
    makeArtifact({ id: "a-3", conversation_id: CONV_ID, status: "superseded", created_at: "2026-05-04T00:00:00Z" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${CONV_ID}/artifacts`)
    assert.equal(res.status, 200)
    const body = await res.json() as { artifacts: Array<{ id: string }> }
    assert.equal(body.artifacts.length, 1)
    assert.equal(body.artifacts[0].id, ART_ID)
  } finally { await close() }
})

test("GET /v1/conversations/:id/artifacts - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/conversations/${CONV_ID}/artifacts`)).status, 500)
  } finally { await close() }
})

// ── GET /v1/artifacts/:id ────────────────────────────────────────────────────
test("GET /v1/artifacts/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${BAD}`)).status, 400) } finally { await close() }
})

test("GET /v1/artifacts/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}`)).status, 404) } finally { await close() }
})

test("GET /v1/artifacts/:id - follows superseded chain + builds parent history", async () => {
  reset()
  // parent (superseded) → child (ready). child.parent_artifact_id = parent.id.
  db.artifacts.push(
    makeArtifact({ id: ART_ID, status: "superseded", version: 1, parent_artifact_id: null, title: "v1" }),
    makeArtifact({ id: "child", status: "ready", version: 2, parent_artifact_id: ART_ID, title: "v2" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { artifact: { id: string; title: string }; history: Array<{ id: string }> }
    // Walked forward to the live head…
    assert.equal(body.artifact.id, "child")
    // …then back across the parent chain.
    assert.equal(body.history.length, 2)
    assert.equal(body.history[0].id, "child")
    assert.equal(body.history[1].id, ART_ID)
  } finally { await close() }
})

test("GET /v1/artifacts/:id - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}`)).status, 500) } finally { await close() }
})

// ── POST /v1/artifacts ───────────────────────────────────────────────────────
test("POST /v1/artifacts - bad conversation_id → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/artifacts`, j({ conversation_id: BAD, content: "x" }))).status, 400)
  } finally { await close() }
})

test("POST /v1/artifacts - no body source → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/artifacts`, j({ conversation_id: CONV_ID }))).status, 400)
  } finally { await close() }
})

test("POST /v1/artifacts - file_path AND content → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts`, j({ conversation_id: CONV_ID, file_path: "x.md", content: "hi" }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/artifacts - success (content) → 201, real classifyArtifact runs", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts`, j({
      conversation_id: CONV_ID, file_path: "report.md", title: "  Spaced Title  ",
      message_id: MSG_ID, project_id: PROJ_ID, created_by: "user", auto_open_preference: "none",
    }))
    assert.equal(res.status, 201)
    const body = await res.json() as { artifact: { artifact_type: string; title: string; created_by: string } }
    assert.equal(db.artifacts.length, 1)
    // classifyArtifact(".md") → markdown
    assert.equal(body.artifact.artifact_type, "markdown")
    assert.equal(body.artifact.title, "Spaced Title")
    assert.equal(body.artifact.created_by, "user")
  } finally { await close() }
})

test("POST /v1/artifacts - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/artifacts`, j({ conversation_id: CONV_ID, content: "x" }))).status, 500)
  } finally { await close() }
})

// ── POST /v1/artifacts/from-action ───────────────────────────────────────────
test("POST /v1/artifacts/from-action - bad action → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/artifacts/from-action`, j({ action: "nope" }))).status, 400)
  } finally { await close() }
})

test("POST /v1/artifacts/from-action - supplied conversation → 201 (spreadsheet)", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/from-action`, j({ action: "new_spreadsheet", conversation_id: CONV_ID, title: "Budget" }))
    assert.equal(res.status, 201)
    const body = await res.json() as { artifact: { artifact_type: string; title: string }; message_id: string; conversation_id: string }
    assert.equal(body.artifact.artifact_type, "spreadsheet")
    assert.equal(body.artifact.title, "Budget")
    assert.equal(body.conversation_id, CONV_ID)
    assert.equal(db.insertedMessages.length, 1)
    assert.equal(db.insertedMessages[0].role, "assistant")
  } finally { await close() }
})

test("POST /v1/artifacts/from-action - auto-creates conversation when none → 201 (document)", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/from-action`, j({ action: "new_document" }))
    assert.equal(res.status, 201)
    const body = await res.json() as { artifact: { artifact_type: string }; conversation_id: string }
    assert.equal(body.artifact.artifact_type, "document")
    // Auto-created conversation id flows through.
    assert.equal(db.conversations.length, 1)
    assert.equal(body.conversation_id, db.conversations[0].id)
  } finally { await close() }
})

test("POST /v1/artifacts/from-action - conversation insert error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    // No conversation_id → route attempts INSERT INTO conversations → throws.
    assert.equal((await fetch(`${baseUrl}/v1/artifacts/from-action`, j({ action: "new_meeting" }))).status, 500)
  } finally { await close() }
})

// ── PATCH /v1/artifacts/:id ──────────────────────────────────────────────────
test("PATCH /v1/artifacts/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${BAD}`, j({ title: "x" }, "PATCH"))).status, 400) } finally { await close() }
})

test("PATCH /v1/artifacts/:id - no updatable fields → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}`, j({}, "PATCH"))).status, 400) } finally { await close() }
})

test("PATCH /v1/artifacts/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}`, j({ title: "x" }, "PATCH"))).status, 404) } finally { await close() }
})

test("PATCH /v1/artifacts/:id - metadata-only update is in-place (no title/content)", async () => {
  reset()
  // Non-workspace type but NO content/title/path change → onlyMeta path → in-place.
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "html", status: "ready" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}`, j({ status: "error", error_message: "boom", autosave_enabled: true, is_saved_to_chat: true }, "PATCH"))
    assert.equal(res.status, 200)
    const body = await res.json() as { artifact: { id: string; status: string } }
    assert.equal(body.artifact.id, ART_ID) // in-place, same row id
    assert.equal(db.artifacts.length, 1)
    assert.equal(db.artifacts[0].status, "error")
    assert.equal(db.artifacts[0].error_message, "boom")
    assert.equal(db.artifacts[0].autosave_enabled, true)
    assert.equal(db.artifacts[0].is_saved_to_chat, true)
  } finally { await close() }
})

test("PATCH /v1/artifacts/:id - title change on non-workspace creates new version", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "html", title: "Old", content: "<p>x</p>", version: 1 }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}`, j({ title: "New Title" }, "PATCH"))
    assert.equal(res.status, 200)
    const body = await res.json() as { artifact: { id: string; title: string; version: number; parent_artifact_id: string | null } }
    assert.notEqual(body.artifact.id, ART_ID) // new row, not in-place
    assert.equal(body.artifact.title, "New Title")
    assert.equal(body.artifact.version, 2)
    assert.equal(body.artifact.parent_artifact_id, ART_ID)
    assert.equal(db.artifacts.find((a) => a.id === ART_ID)!.status, "superseded")
  } finally { await close() }
})

test("PATCH /v1/artifacts/:id - workspace structured_data update stays in-place", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "spreadsheet", content: null }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}`, j({ structured_data: { cols: ["A"], rows: [["1"]] }, content: "x" }, "PATCH"))
    assert.equal(res.status, 200)
    const body = await res.json() as { artifact: { id: string } }
    assert.equal(body.artifact.id, ART_ID)
    assert.equal(db.artifacts.length, 1) // no new version row
    assert.deepEqual(db.artifacts[0].structured_data, { cols: ["A"], rows: [["1"]] })
  } finally { await close() }
})

test("PATCH /v1/artifacts/:id - non-workspace content change creates new version + supersedes", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "html", content: "<p>old</p>", version: 1, title: "Doc" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}`, j({ content: "<p>new</p>", version_note: "edited" }, "PATCH"))
    assert.equal(res.status, 200)
    const body = await res.json() as { artifact: { id: string; version: number; parent_artifact_id: string | null } }
    assert.notEqual(body.artifact.id, ART_ID) // new row
    assert.equal(body.artifact.version, 2)
    assert.equal(body.artifact.parent_artifact_id, ART_ID)
    assert.equal(db.artifacts.length, 2)
    assert.equal(db.artifacts.find((a) => a.id === ART_ID)!.status, "superseded")
  } finally { await close() }
})

test("PATCH /v1/artifacts/:id - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}`, j({ title: "x" }, "PATCH"))).status, 500) } finally { await close() }
})

// ── DELETE /v1/artifacts/:id ─────────────────────────────────────────────────
test("DELETE /v1/artifacts/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${BAD}`, { method: "DELETE" })).status, 400) } finally { await close() }
})

test("DELETE /v1/artifacts/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}`, { method: "DELETE" })).status, 404) } finally { await close() }
})

test("DELETE /v1/artifacts/:id - soft-delete → 200", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    const body = await res.json() as { deleted: boolean }
    assert.equal(body.deleted, true)
    assert.equal(db.artifacts[0].status, "deleted")
  } finally { await close() }
})

// ── GET /v1/artifacts/:id/serve ──────────────────────────────────────────────
test("GET /v1/artifacts/:id/serve - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${BAD}/serve`)).status, 400) } finally { await close() }
})

test("GET /v1/artifacts/:id/serve - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/serve`)).status, 404) } finally { await close() }
})

test("GET /v1/artifacts/:id/serve - inline content body", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, content: "raw-body", mime_type: "text/plain; charset=utf-8" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/serve`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("x-content-type-options"), "nosniff")
    assert.equal(await res.text(), "raw-body")
  } finally { await close() }
})

test("GET /v1/artifacts/:id/serve - structured_data body when no content", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, content: null, structured_data: { a: 1 }, mime_type: "application/json; charset=utf-8" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/serve`)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { a: 1 })
  } finally { await close() }
})

test("GET /v1/artifacts/:id/serve - no body at all → 404", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, content: null, structured_data: null, file_path: null }))
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/serve`)).status, 404) } finally { await close() }
})

test("GET /v1/artifacts/:id/serve - file_path but project has no folder → 404", async () => {
  reset()
  db.projects.push({ id: PROJ_ID, folder_path: null })
  db.artifacts.push(makeArtifact({ id: ART_ID, content: null, structured_data: null, file_path: "doc.txt", project_id: PROJ_ID, mime_type: null }))
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/serve`)).status, 404) } finally { await close() }
})

test("GET /v1/artifacts/:id/serve - path traversal → 403", async () => {
  reset()
  db.projects.push({ id: PROJ_ID, folder_path: PROJECT_DIR })
  db.artifacts.push(makeArtifact({ id: ART_ID, content: null, structured_data: null, file_path: "../../etc/passwd", project_id: PROJ_ID, mime_type: null }))
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/serve`)).status, 403) } finally { await close() }
})

test("GET /v1/artifacts/:id/serve - reads real file from project folder", async () => {
  reset()
  const fname = "served.txt"
  writeFileSync(join(PROJECT_DIR, fname), "from-disk")
  db.projects.push({ id: PROJ_ID, folder_path: PROJECT_DIR })
  db.artifacts.push(makeArtifact({ id: ART_ID, content: null, structured_data: null, file_path: fname, project_id: PROJ_ID, mime_type: null, title: "served.txt" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/serve`)
    assert.equal(res.status, 200)
    assert.equal(await res.text(), "from-disk")
  } finally { await close() }
})

test("GET /v1/artifacts/:id/serve - missing file on disk → 404", async () => {
  reset()
  db.projects.push({ id: PROJ_ID, folder_path: PROJECT_DIR })
  db.artifacts.push(makeArtifact({ id: ART_ID, content: null, structured_data: null, file_path: "does-not-exist.txt", project_id: PROJ_ID, mime_type: null }))
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/serve`)).status, 404) } finally { await close() }
})

test("GET /v1/artifacts/:id/serve - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/serve`)).status, 500) } finally { await close() }
})

// ── POST /v1/artifacts/:id/save-to-project ───────────────────────────────────
test("POST /v1/artifacts/:id/save-to-project - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${BAD}/save-to-project`, j({ project_id: PROJ_ID }))).status, 400) } finally { await close() }
})

test("POST /v1/artifacts/:id/save-to-project - missing project_id → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/save-to-project`, j({}))).status, 400) } finally { await close() }
})

test("POST /v1/artifacts/:id/save-to-project - artifact not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/save-to-project`, j({ project_id: PROJ_ID }))).status, 404) } finally { await close() }
})

test("POST /v1/artifacts/:id/save-to-project - project has no folder → 404", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID }))
  db.projects.push({ id: PROJ_ID, folder_path: null })
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/save-to-project`, j({ project_id: PROJ_ID }))).status, 404) } finally { await close() }
})

test("POST /v1/artifacts/:id/save-to-project - document exports md + writes file → 200", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "document", content: "<h1>Hello</h1><p>Body</p>", title: "My Doc" }))
  db.projects.push({ id: PROJ_ID, folder_path: PROJECT_DIR })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/save-to-project`, j({ project_id: PROJ_ID }))
    assert.equal(res.status, 200)
    const body = await res.json() as { artifact: { is_saved_to_project: boolean }; file_path: string; absolute_path: string }
    assert.ok(body.file_path.endsWith(".md"))
    assert.ok(body.file_path.startsWith("canvas/documents/"))
    assert.ok(existsSync(body.absolute_path))
    assert.equal(db.artifacts[0].is_saved_to_project, true)
  } finally { await close() }
})

test("POST /v1/artifacts/:id/save-to-project - inline content type saves verbatim", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "text", content: "plain text", file_path: "note.txt", file_extension: null, title: "Note" }))
  db.projects.push({ id: PROJ_ID, folder_path: PROJECT_DIR })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/save-to-project`, j({ project_id: PROJ_ID, folder: "custom" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { file_path: string; absolute_path: string }
    assert.ok(body.file_path.startsWith("canvas/custom/"))
    assert.ok(body.file_path.endsWith(".txt"))
    assert.equal(readFileSync(body.absolute_path, "utf8"), "plain text")
  } finally { await close() }
})

test("POST /v1/artifacts/:id/save-to-project - no body to save → 400", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "unknown", content: null, structured_data: null, file_path: null }))
  db.projects.push({ id: PROJ_ID, folder_path: PROJECT_DIR })
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/save-to-project`, j({ project_id: PROJ_ID }))).status, 400) } finally { await close() }
})

test("POST /v1/artifacts/:id/save-to-project - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/save-to-project`, j({ project_id: PROJ_ID }))).status, 500) } finally { await close() }
})

// ── POST /v1/artifacts/:id/export ────────────────────────────────────────────
test("POST /v1/artifacts/:id/export - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${BAD}/export`, j({ format: "md" }))).status, 400) } finally { await close() }
})

test("POST /v1/artifacts/:id/export - missing format → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/export`, j({}))).status, 400) } finally { await close() }
})

test("POST /v1/artifacts/:id/export - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/export`, j({ format: "md" }))).status, 404) } finally { await close() }
})

test("POST /v1/artifacts/:id/export - unsupported format → 400 with supported list", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "document", content: "<p>x</p>", title: "Doc" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/export`, j({ format: "pdf" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string; supported_formats: string[] }
    assert.ok(Array.isArray(body.supported_formats))
    assert.ok(body.supported_formats.includes("md"))
  } finally { await close() }
})

test("POST /v1/artifacts/:id/export - inline download bytes → 200", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "document", content: "<h1>Title</h1><p>Hi</p>", title: "Doc" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/export`, j({ format: "md" }))
    assert.equal(res.status, 200)
    assert.ok((res.headers.get("content-disposition") ?? "").includes("attachment"))
    const text = await res.text()
    assert.ok(text.includes("# Doc"))
  } finally { await close() }
})

test("POST /v1/artifacts/:id/export - persist without project → 400", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "document", content: "<p>x</p>", project_id: null, title: "Doc" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/export`, j({ format: "md", persist: true }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/artifacts/:id/export - persist project folder missing → 400", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "document", content: "<p>x</p>", project_id: PROJ_ID, title: "Doc" }))
  db.projects.push({ id: PROJ_ID, folder_path: null })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/export`, j({ format: "md", persist: true }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("POST /v1/artifacts/:id/export - persist writes file + updates export_paths → 200", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "document", content: "<h1>Title</h1><p>Hi</p>", project_id: PROJ_ID, title: "Doc", export_paths: {} }))
  db.projects.push({ id: PROJ_ID, folder_path: PROJECT_DIR })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/export`, j({ format: "md", persist: true }))
    assert.equal(res.status, 200)
    const body = await res.json() as { persisted: boolean; format: string; file_path: string; size: number }
    assert.equal(body.persisted, true)
    assert.equal(body.format, "md")
    assert.ok(body.file_path.startsWith("canvas/exports/"))
    assert.ok(existsSync(join(PROJECT_DIR, body.file_path)))
    assert.equal(db.artifacts[0].export_paths.md, body.file_path)
  } finally { await close() }
})

test("POST /v1/artifacts/:id/export - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/export`, j({ format: "md" }))).status, 500) } finally { await close() }
})

// ── POST /v1/artifacts/:id/audio ─────────────────────────────────────────────
const audioReq = (body: BodyInit | undefined, contentType = "audio/webm") => ({
  method: "POST", headers: { "Content-Type": contentType }, body,
})

test("POST /v1/artifacts/:id/audio - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${BAD}/audio`, audioReq(Buffer.from("x")))).status, 400) } finally { await close() }
})

test("POST /v1/artifacts/:id/audio - empty body → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/audio`, audioReq(Buffer.alloc(0)))).status, 400) } finally { await close() }
})

test("POST /v1/artifacts/:id/audio - artifact not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/audio`, audioReq(Buffer.from("bytes")))).status, 404) } finally { await close() }
})

test("POST /v1/artifacts/:id/audio - no project → 400", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "meeting_recording", project_id: null, structured_data: {} }))
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/audio`, audioReq(Buffer.from("bytes")))).status, 400) } finally { await close() }
})

test("POST /v1/artifacts/:id/audio - project folder missing → 400", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "meeting_recording", project_id: PROJ_ID, structured_data: {} }))
  db.projects.push({ id: PROJ_ID, folder_path: null })
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/audio`, audioReq(Buffer.from("bytes")))).status, 400) } finally { await close() }
})

test("POST /v1/artifacts/:id/audio - writes audio + updates structured_data → 200", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "meeting_recording", project_id: PROJ_ID, structured_data: { transcript: "" }, title: "Meeting" }))
  db.projects.push({ id: PROJ_ID, folder_path: PROJECT_DIR })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/audio`, audioReq(Buffer.from("RIFFAUDIO"), "audio/ogg"))
    assert.equal(res.status, 200)
    const body = await res.json() as { file_path: string; size: number }
    assert.ok(body.file_path.startsWith("canvas/meetings/audio/"))
    assert.ok(body.file_path.endsWith(".ogg"))
    assert.equal(body.size, Buffer.from("RIFFAUDIO").length)
    assert.ok(existsSync(join(PROJECT_DIR, body.file_path)))
    const sd = db.artifacts[0].structured_data as Record<string, unknown>
    assert.equal(sd.audio_path, body.file_path)
    assert.equal(sd.audio_size, body.size)
  } finally { await close() }
})

test("POST /v1/artifacts/:id/audio - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/audio`, audioReq(Buffer.from("bytes")))).status, 500) } finally { await close() }
})

// ── GET /v1/artifacts/:id/exports ────────────────────────────────────────────
test("GET /v1/artifacts/:id/exports - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${BAD}/exports`)).status, 400) } finally { await close() }
})

test("GET /v1/artifacts/:id/exports - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/exports`)).status, 404) } finally { await close() }
})

test("GET /v1/artifacts/:id/exports - formats + persisted map → 200", async () => {
  reset()
  db.artifacts.push(makeArtifact({ id: ART_ID, artifact_type: "spreadsheet", export_paths: { csv: "canvas/exports/x.csv" } }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/exports`)
    assert.equal(res.status, 200)
    const body = await res.json() as { artifact_type: string; formats: string[]; persisted: Record<string, string> }
    assert.equal(body.artifact_type, "spreadsheet")
    assert.ok(body.formats.includes("csv"))
    assert.equal(body.persisted.csv, "canvas/exports/x.csv")
  } finally { await close() }
})

test("GET /v1/artifacts/:id/exports - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/artifacts/${ART_ID}/exports`)).status, 500) } finally { await close() }
})
