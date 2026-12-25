/**
 * Files route tests (services/api/src/routes/files.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), files/extract.js (synthetic extract
 * result), and workflows/file-trigger-fire.js (no-op). Uses the REAL
 * lib/validation.js (pure) so UUID_REGEX is exercised too.
 *
 * WORKSPACE_DIR is pointed at an os.tmpdir() sandbox so the route's
 * real mkdir/writeFile/readFile/stat/unlink fs calls stay hermetic.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Sandbox workspace - must be set BEFORE the route module is imported,
// since routes/files.ts reads process.env.WORKSPACE_DIR at load time.
const WORKSPACE_DIR = mkdtempSync(join(tmpdir(), "sandy-files-"))
process.env.WORKSPACE_DIR = WORKSPACE_DIR

interface FileRow {
  id: string
  conversation_id: string | null
  project_id: string | null
  original_filename: string
  stored_filename: string
  mime_type: string
  file_extension: string | null
  size_bytes: number | string
  storage_path: string
  scope: "chat" | "project" | "library"
  status: string
  extracted_text_path: string | null
  extracted_text_preview: string | null
  metadata: Record<string, unknown>
  created_by: string
  error_message: string | null
  created_at: string
  updated_at: string
}

function makeFile(over: Partial<FileRow> = {}): FileRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    conversation_id: null,
    project_id: null,
    original_filename: "note.txt",
    stored_filename: "11111111-1111-4111-8111-111111111111__note.txt",
    mime_type: "text/plain",
    file_extension: "txt",
    size_bytes: 5,
    storage_path: "files/2026/05/11111111-1111-4111-8111-111111111111__note.txt",
    scope: "chat",
    status: "ready",
    extracted_text_path: null,
    extracted_text_preview: "hello",
    metadata: {},
    created_by: "system",
    error_message: null,
    created_at: "2026-05-01T00:00:00Z",
    updated_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

const db = {
  files: [] as FileRow[],
  projects: [] as Array<{ id: string }>,
  attachments: [] as Array<{ file_id: string }>,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── upload: workflow subscription lookup (fired async, mocked away) ──
      if (s.includes("FROM workflow_file_subscriptions")) return { rows: [] }

      // ── upload: INSERT INTO files ... RETURNING * ───────────────────────
      if (s.startsWith("INSERT INTO files")) {
        const [conversation_id, project_id, original, mime, ext, size, scope] =
          params as [string | null, string | null, string, string, string | null, number, FileRow["scope"]]
        const row = makeFile({
          id: `f-${db.files.length + 1}`,
          conversation_id, project_id,
          original_filename: original,
          stored_filename: "__pending__",
          mime_type: mime,
          file_extension: ext,
          size_bytes: size,
          storage_path: "__pending__",
          scope,
          status: "uploading",
          extracted_text_preview: null,
        })
        db.files.push(row)
        return { rows: [row] }
      }

      // ── upload: UPDATE files SET stored_filename ... RETURNING * ─────────
      if (s.startsWith("UPDATE files SET stored_filename")) {
        const [stored, storagePath, status, extractedPath, preview, metaJson, errMsg, id] =
          params as [string, string, string, string | null, string | null, string, string | null, string]
        const f = db.files.find((x) => x.id === id)
        if (!f) return { rows: [] }
        f.stored_filename = stored
        f.storage_path = storagePath
        f.status = status
        f.extracted_text_path = extractedPath
        f.extracted_text_preview = preview
        f.metadata = JSON.parse(metaJson) as Record<string, unknown>
        f.error_message = errMsg
        return { rows: [f] }
      }

      // ── DELETE soft path: UPDATE files SET status = 'deleted' ───────────
      if (s.startsWith("UPDATE files SET status = 'deleted'")) {
        const [id] = params as [string]
        const f = db.files.find((x) => x.id === id)
        if (f) f.status = "deleted"
        return { rows: [], rowCount: f ? 1 : 0 }
      }

      // ── promote: UPDATE files SET project_id = $1, scope = 'project' ────
      if (s.startsWith("UPDATE files SET project_id = $1, scope = 'project'")) {
        const [projectId, fileId] = params as [string, string]
        const f = db.files.find((x) => x.id === fileId && x.status !== "deleted")
        if (!f) return { rows: [] }
        f.project_id = projectId
        f.scope = "project"
        return { rows: [f] }
      }

      // ── detach: UPDATE files SET project_id = NULL, scope = 'chat' ──────
      if (s.startsWith("UPDATE files SET project_id = NULL, scope = 'chat'")) {
        const [fileId, projectId] = params as [string, string]
        const f = db.files.find((x) => x.id === fileId && x.project_id === projectId)
        if (!f) return { rows: [] }
        f.project_id = null
        f.scope = "chat"
        return { rows: [f] }
      }

      // ── GET serve / metadata: SELECT * FROM files WHERE id = $1 AND status != 'deleted' ──
      if (s.startsWith("SELECT * FROM files WHERE id = $1 AND status != 'deleted'")) {
        const [id] = params as [string]
        return { rows: db.files.filter((x) => x.id === id && x.status !== "deleted") }
      }

      // ── DELETE preflight: SELECT * FROM files WHERE id = $1 ─────────────
      if (s.startsWith("SELECT * FROM files WHERE id = $1")) {
        const [id] = params as [string]
        return { rows: db.files.filter((x) => x.id === id) }
      }

      // ── DELETE: ref count from message_attachments ─────────────────────
      if (s.startsWith("SELECT count(*) FROM message_attachments WHERE file_id = $1")) {
        const [fid] = params as [string]
        const count = db.attachments.filter((a) => a.file_id === fid).length
        return { rows: [{ count: String(count) }] }
      }

      // ── DELETE hard: DELETE FROM files WHERE id = $1 ───────────────────
      if (s.startsWith("DELETE FROM files WHERE id = $1")) {
        const [id] = params as [string]
        const before = db.files.length
        db.files = db.files.filter((x) => x.id !== id)
        return { rows: [], rowCount: before - db.files.length }
      }

      // ── conversations list: SELECT DISTINCT f.* FROM files f LEFT JOIN ──
      if (s.startsWith("SELECT DISTINCT f.* FROM files f")) {
        const [cid] = params as [string]
        const direct = db.files.filter((x) => x.status !== "deleted" && x.conversation_id === cid)
        return { rows: direct }
      }

      // ── projects list: SELECT * FROM files WHERE project_id = $1 ────────
      if (s.startsWith("SELECT * FROM files WHERE project_id = $1 AND status != 'deleted'")) {
        const [pid] = params as [string]
        return { rows: db.files.filter((x) => x.project_id === pid && x.status !== "deleted") }
      }

      // ── promote preflight: SELECT id FROM projects WHERE id = $1 ───────
      if (s.startsWith("SELECT id FROM projects WHERE id = $1")) {
        const [pid] = params as [string]
        return { rows: db.projects.filter((p) => p.id === pid).map((p) => ({ id: p.id })) }
      }

      return { rows: [] }
    },
  },
})

// Synthetic text-extraction - avoid the lazy pdf/docx/xlsx imports and
// the real readFile, so upload stays hermetic and deterministic.
let nextExtract: {
  status: "ready" | "processing" | "failed"
  preview: string | null
  full_text: string | null
  metadata: Record<string, unknown>
  error?: string
} = { status: "ready", preview: "preview text", full_text: "full text body", metadata: { length: 14 } }

mock.module("../lib/files/extract.js", {
  namedExports: {
    extractFile: async () => nextExtract,
    resolveMime: (rawMime: string, filename: string): string => {
      const m = (rawMime ?? "").toLowerCase().split(";")[0].trim()
      const isGeneric = !m || m === "application/octet-stream" || m === "binary/octet-stream"
      if (!isGeneric) return m
      if (filename.endsWith(".md")) return "text/markdown"
      if (filename.endsWith(".txt")) return "text/plain"
      return m || "application/octet-stream"
    },
    ALLOWED_MIME: new Set<string>([
      "text/plain", "text/markdown", "application/json", "application/pdf",
      "image/png", "application/octet-stream",
    ]),
    MAX_UPLOAD_BYTES: 25 * 1024 * 1024,
    MAX_FILES_PER_MESSAGE: 10,
  },
})

const fired: unknown[] = []
mock.module("../lib/workflows/file-trigger-fire.js", {
  namedExports: {
    fireFileUploadedTriggers: async (opts: unknown) => { fired.push(opts) },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const files = (await import(`../routes/files.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(files)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.files = []; db.projects = []; db.attachments = []; db.throwNext = false
  fired.length = 0
  nextExtract = { status: "ready", preview: "preview text", full_text: "full text body", metadata: { length: 14 } }
}

const ID = "11111111-1111-4111-8111-111111111111"
const PROJ = "22222222-2222-4222-8222-222222222222"
const FILE2 = "33333333-3333-4333-8333-333333333333"
const CONV = "44444444-4444-4444-8444-444444444444"
const BAD = "not-a-uuid"

/** Place a real file on disk at WORKSPACE_DIR/<rel> so serve/stat work. */
function placeOnDisk(rel: string, contents = "hello"): void {
  const abs = join(WORKSPACE_DIR, rel)
  mkdirSync(join(abs, ".."), { recursive: true })
  writeFileSync(abs, contents)
}

// ── POST /v1/files/upload ────────────────────────────────────────────────────
test("POST /v1/files/upload - empty body → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/files/upload`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Filename": "a.txt" },
      body: "",
    })
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Empty upload")
  } finally { await close() }
})

test("POST /v1/files/upload - unsupported mime → 415", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/files/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/x-msdownload", "X-Filename": "bad.exe" },
      body: "MZbinary",
    })
    assert.equal(res.status, 415)
    const body = await res.json() as { error: string }
    assert.ok(body.error.startsWith("Unsupported file type"))
  } finally { await close() }
})

test("POST /v1/files/upload - success → 201 (inserts + updates row, fires triggers)", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/files/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain",
        "X-Filename": "hello.txt",
        "X-Conversation-Id": CONV,
        "X-Scope": "chat",
      },
      body: "hello world",
    })
    assert.equal(res.status, 201)
    const body = await res.json() as { file: { id: string; status: string; stored_filename: string; storage_path: string; extracted_text_preview: string | null } }
    assert.equal(db.files.length, 1)
    assert.equal(body.file.status, "ready")
    assert.ok(body.file.stored_filename.endsWith("__hello.txt"))
    assert.ok(body.file.storage_path.startsWith("files/"))
    assert.equal(body.file.extracted_text_preview, "preview text")
    assert.equal(fired.length, 1)
    // The bytes were written to the sandbox workspace.
    assert.ok(existsSync(join(WORKSPACE_DIR, body.file.storage_path)))
  } finally { await close() }
})

test("POST /v1/files/upload - project scope + octet-stream resolves via filename", async () => {
  reset()
  nextExtract = { status: "ready", preview: null, full_text: null, metadata: { kind: "binary" } }
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/files/upload`, {
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Filename": "readme.md",
        "X-Project-Id": PROJ,
        "X-Scope": "project",
      },
      body: "# Title",
    })
    assert.equal(res.status, 201)
    const body = await res.json() as { file: { mime_type: string; scope: string; extracted_text_path: string | null } }
    assert.equal(body.file.mime_type, "text/markdown")
    assert.equal(body.file.scope, "project")
    // No full_text → no extracted text path persisted.
    assert.equal(body.file.extracted_text_path, null)
  } finally { await close() }
})

test("POST /v1/files/upload - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/files/upload`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Filename": "x.txt" },
      body: "data",
    })
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

test("POST /v1/files/upload - extensionless filename → guessExt fallback", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    // No extension on the filename forces the route through guessExt(mime).
    // text/plain content-type avoids the app-level express.json() parser
    // so the route-level express.raw() keeps req.body as a Buffer.
    const res = await fetch(`${baseUrl}/v1/files/upload`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Filename": "datadump" },
      body: "plain bytes, no extension",
    })
    assert.equal(res.status, 201)
    const body = await res.json() as { file: { file_extension: string | null } }
    assert.equal(body.file.file_extension, "plain")
  } finally { await close() }
})

// ── GET /v1/files/:id ────────────────────────────────────────────────────────
test("GET /v1/files/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/files/${BAD}`)).status, 400) } finally { await close() }
})

test("GET /v1/files/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/files/${ID}`)).status, 404) } finally { await close() }
})

test("GET /v1/files/:id - success → 200 with file", async () => {
  reset()
  db.files.push(makeFile({ id: ID }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/files/${ID}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { file: { id: string } }
    assert.equal(body.file.id, ID)
  } finally { await close() }
})

test("GET /v1/files/:id - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/files/${ID}`)).status, 500) } finally { await close() }
})

// ── GET /v1/files/:id/serve ──────────────────────────────────────────────────
test("GET /v1/files/:id/serve - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/files/${BAD}/serve`)).status, 400) } finally { await close() }
})

test("GET /v1/files/:id/serve - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/files/${ID}/serve`)).status, 404) } finally { await close() }
})

test("GET /v1/files/:id/serve - file missing on disk → 404", async () => {
  reset()
  db.files.push(makeFile({ id: ID, storage_path: "files/2026/05/does-not-exist.txt" }))
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/files/${ID}/serve`)).status, 404) } finally { await close() }
})

test("GET /v1/files/:id/serve - path escape → 403", async () => {
  reset()
  db.files.push(makeFile({ id: ID, storage_path: "../../etc/passwd" }))
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/files/${ID}/serve`)).status, 403) } finally { await close() }
})

test("GET /v1/files/:id/serve - success streams bytes with headers", async () => {
  reset()
  const rel = "files/2026/05/served.txt"
  placeOnDisk(rel, "served-bytes")
  db.files.push(makeFile({ id: ID, storage_path: rel, mime_type: "text/plain", original_filename: "served.txt" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/files/${ID}/serve`)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get("x-content-type-options"), "nosniff")
    assert.match(res.headers.get("content-disposition") ?? "", /served\.txt/)
    assert.equal(await res.text(), "served-bytes")
  } finally { await close() }
})

test("GET /v1/files/:id/serve - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/files/${ID}/serve`)).status, 500) } finally { await close() }
})

// ── DELETE /v1/files/:id ─────────────────────────────────────────────────────
test("DELETE /v1/files/:id - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/files/${BAD}`, { method: "DELETE" })).status, 400) } finally { await close() }
})

test("DELETE /v1/files/:id - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/files/${ID}`, { method: "DELETE" })).status, 404) } finally { await close() }
})

test("DELETE /v1/files/:id - soft delete when referenced", async () => {
  reset()
  db.files.push(makeFile({ id: ID }))
  db.attachments.push({ file_id: ID }, { file_id: ID })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/files/${ID}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    const body = await res.json() as { deleted: boolean; mode: string; references: number }
    assert.equal(body.mode, "soft")
    assert.equal(body.references, 2)
    assert.equal(db.files[0].status, "deleted")
    assert.equal(db.files.length, 1)
  } finally { await close() }
})

test("DELETE /v1/files/:id - hard delete removes row + bytes", async () => {
  reset()
  const rel = "files/2026/05/hard.txt"
  const txtRel = "files/2026/05/11111111.extracted.txt"
  placeOnDisk(rel, "bytes")
  placeOnDisk(txtRel, "extracted")
  db.files.push(makeFile({ id: ID, storage_path: rel, extracted_text_path: txtRel }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/files/${ID}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    const body = await res.json() as { deleted: boolean; mode: string }
    assert.equal(body.mode, "hard")
    assert.equal(db.files.length, 0)
    assert.equal(existsSync(join(WORKSPACE_DIR, rel)), false)
    assert.equal(existsSync(join(WORKSPACE_DIR, txtRel)), false)
  } finally { await close() }
})

test("DELETE /v1/files/:id - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/files/${ID}`, { method: "DELETE" })).status, 500) } finally { await close() }
})

// ── GET /v1/conversations/:id/files ──────────────────────────────────────────
test("GET /v1/conversations/:id/files - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/conversations/${BAD}/files`)).status, 400) } finally { await close() }
})

test("GET /v1/conversations/:id/files - lists conversation-scoped files", async () => {
  reset()
  db.files.push(makeFile({ id: ID, conversation_id: CONV }))
  db.files.push(makeFile({ id: FILE2, conversation_id: null }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/conversations/${CONV}/files`)
    assert.equal(res.status, 200)
    const body = await res.json() as { files: Array<{ id: string }> }
    assert.equal(body.files.length, 1)
    assert.equal(body.files[0].id, ID)
  } finally { await close() }
})

test("GET /v1/conversations/:id/files - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/conversations/${CONV}/files`)).status, 500) } finally { await close() }
})

// ── GET /v1/projects/:id/files ───────────────────────────────────────────────
test("GET /v1/projects/:id/files - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/${BAD}/files`)).status, 400) } finally { await close() }
})

test("GET /v1/projects/:id/files - lists project-scoped files", async () => {
  reset()
  db.files.push(makeFile({ id: ID, project_id: PROJ, scope: "project" }))
  db.files.push(makeFile({ id: FILE2, project_id: PROJ, scope: "project", status: "deleted" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/${PROJ}/files`)
    assert.equal(res.status, 200)
    const body = await res.json() as { files: Array<{ id: string }> }
    assert.equal(body.files.length, 1)
    assert.equal(body.files[0].id, ID)
  } finally { await close() }
})

test("GET /v1/projects/:id/files - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/${PROJ}/files`)).status, 500) } finally { await close() }
})

// ── POST /v1/projects/:id/files/:fileId (promote) ────────────────────────────
test("POST /v1/projects/:id/files/:fileId - invalid project uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/${BAD}/files/${ID}`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/projects/:id/files/:fileId - invalid file uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/${PROJ}/files/${BAD}`, { method: "POST" })).status, 400) } finally { await close() }
})

test("POST /v1/projects/:id/files/:fileId - project not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/${PROJ}/files/${ID}`, { method: "POST" })
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Project not found")
  } finally { await close() }
})

test("POST /v1/projects/:id/files/:fileId - file not found → 404", async () => {
  reset()
  db.projects.push({ id: PROJ })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/${PROJ}/files/${ID}`, { method: "POST" })
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "File not found")
  } finally { await close() }
})

test("POST /v1/projects/:id/files/:fileId - promote success", async () => {
  reset()
  db.projects.push({ id: PROJ })
  db.files.push(makeFile({ id: ID, scope: "chat", project_id: null }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/${PROJ}/files/${ID}`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { file: { scope: string; project_id: string } }
    assert.equal(body.file.scope, "project")
    assert.equal(body.file.project_id, PROJ)
    assert.equal(db.files[0].scope, "project")
  } finally { await close() }
})

test("POST /v1/projects/:id/files/:fileId - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/${PROJ}/files/${ID}`, { method: "POST" })).status, 500) } finally { await close() }
})

// ── DELETE /v1/projects/:id/files/:fileId (detach) ───────────────────────────
test("DELETE /v1/projects/:id/files/:fileId - invalid uuid → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/${BAD}/files/${ID}`, { method: "DELETE" })).status, 400) } finally { await close() }
})

test("DELETE /v1/projects/:id/files/:fileId - not in project → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/${PROJ}/files/${ID}`, { method: "DELETE" })
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "File not in project")
  } finally { await close() }
})

test("DELETE /v1/projects/:id/files/:fileId - detach success", async () => {
  reset()
  db.files.push(makeFile({ id: ID, project_id: PROJ, scope: "project" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/${PROJ}/files/${ID}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    const body = await res.json() as { file: { scope: string; project_id: string | null } }
    assert.equal(body.file.scope, "chat")
    assert.equal(body.file.project_id, null)
    assert.equal(db.files[0].project_id, null)
  } finally { await close() }
})

test("DELETE /v1/projects/:id/files/:fileId - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/${PROJ}/files/${ID}`, { method: "DELETE" })).status, 500) } finally { await close() }
})
