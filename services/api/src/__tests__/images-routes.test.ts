/**
 * Image generation route tests (services/api/src/routes/images.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake) and images/generate.js (the provider
 * wrapper that would otherwise hit OpenAI/Google over the network).
 *
 * Uses the REAL validation.js (UUID_REGEX) so the conversation_id /
 * project_id / message_id UUID branches are exercised live, and the
 * REAL node:fs/promises with WORKSPACE_DIR pointed at an OS temp dir
 * so mkdir/writeFile run for free without touching /workspace.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

// Real workspace dir so the route's mkdir/writeFile succeed harmlessly.
const WORKSPACE = mkdtempSync(join(tmpdir(), "images-test-"))
process.env.WORKSPACE_DIR = WORKSPACE

interface FileRow {
  id: string
  conversation_id: string | null
  project_id: string | null
  original_filename: string
  stored_filename: string
  mime_type: string
  file_extension: string
  size_bytes: string | number
  storage_path: string
  scope: string
  status: string
  metadata: string
  created_by: string
}

interface ArtifactRow {
  id: string
  conversation_id: string | null
  message_id: string | null
  project_id: string | null
  title: string
  file_path: string
  artifact_type: string
  mime_type: string
}

const db = {
  files: [] as FileRow[],
  artifacts: [] as ArtifactRow[],
  fileSeq: 0,
  artifactSeq: 0,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── INSERT INTO files ... RETURNING id ──────────────────────────
      if (s.startsWith("INSERT INTO files")) {
        const [conversation_id, project_id, original_filename, mime_type, size_bytes, metadata] =
          params as [string | null, string | null, string, string, number, string]
        db.fileSeq += 1
        const id = `f-${db.fileSeq}`
        const row: FileRow = {
          id,
          conversation_id,
          project_id,
          original_filename,
          stored_filename: "__pending__",
          mime_type,
          file_extension: "png",
          size_bytes,
          storage_path: "__pending__",
          scope: "chat",
          status: "ready",
          metadata,
          created_by: "system",
        }
        db.files.push(row)
        return { rows: [{ id }], rowCount: 1 }
      }

      // ── UPDATE files SET stored_filename ... RETURNING * ────────────
      if (s.startsWith("UPDATE files SET stored_filename = $1, storage_path = $2 WHERE id = $3 RETURNING *")) {
        const [stored, relPath, id] = params as [string, string, string]
        const row = db.files.find((f) => f.id === id)
        if (!row) return { rows: [], rowCount: 0 }
        row.stored_filename = stored
        row.storage_path = relPath
        return { rows: [row], rowCount: 1 }
      }

      // ── INSERT INTO artifacts ... RETURNING id ──────────────────────
      if (s.startsWith("INSERT INTO artifacts")) {
        const [conversation_id, message_id, project_id, title, file_path, mime_type] =
          params as [string, string | null, string | null, string, string, string]
        db.artifactSeq += 1
        const id = `a-${db.artifactSeq}`
        db.artifacts.push({
          id,
          conversation_id,
          message_id,
          project_id,
          title,
          file_path,
          artifact_type: "image",
          mime_type,
        })
        return { rows: [{ id }], rowCount: 1 }
      }

      return { rows: [] }
    },
  },
})

// images/generate.js - the provider wrapper that hits OpenAI / Google
// over HTTP. Synthesize a deterministic result + an ImageProviderError
// class the route can `instanceof`-check. `db`-independent toggles are
// encoded in the prompt text so each branch is reachable.
class ImageProviderError extends Error {
  constructor(public provider: string, public status: number, message: string) {
    super(message)
    this.name = "ImageProviderError"
  }
}

mock.module("../lib/images/generate.js", {
  namedExports: {
    ImageProviderError,
    SUPPORTED_PROVIDERS: ["openai", "gemini", "auto"] as const,
    generateImage: async (req: { prompt: string; provider: string; size: string }) => {
      if (req.prompt.includes("provider-4xx")) {
        throw new ImageProviderError("openai", 429, "gpt-image-1 429: rate limited")
      }
      if (req.prompt.includes("provider-upstream")) {
        // status < 400 → route maps to 502
        throw new ImageProviderError("auto", 0, "No image provider configured")
      }
      if (req.prompt.includes("provider-plain")) {
        throw new Error("plain non-provider failure")
      }
      return {
        bytes: Buffer.from("fake-png-bytes"),
        mime: "image/png",
        provider: req.provider === "openai" ? "openai" : "gemini",
        model: req.provider === "openai" ? "gpt-image-1" : "gemini-2.5-flash-image",
      }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const images = (await import(`../routes/images.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(images)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.files = []; db.artifacts = []; db.fileSeq = 0; db.artifactSeq = 0; db.throwNext = false
}

const CONV_ID = "11111111-1111-4111-8111-111111111111"
const PROJ_ID = "22222222-2222-4222-8222-222222222222"
const MSG_ID = "33333333-3333-4333-8333-333333333333"
const j = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

interface OkBody {
  file: { id: string; stored_filename: string; storage_path: string; status: string }
  artifact_id: string | null
  provider: string
  model: string
  url: string
}

// ── POST /v1/images/generate - validation ────────────────────────────────────
test("POST /v1/images/generate - missing prompt → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/images/generate`, j({}))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "prompt is required")
    assert.equal(db.files.length, 0)
  } finally { await close() }
})

test("POST /v1/images/generate - whitespace-only prompt → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/images/generate`, j({ prompt: "   " }))
    assert.equal(res.status, 400)
  } finally { await close() }
})

// ── POST /v1/images/generate - happy paths ───────────────────────────────────
test("POST /v1/images/generate - success without conversation_id → 201, no artifact", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/images/generate`, j({ prompt: "a red cube on a table" }))
    assert.equal(res.status, 201)
    const body = await res.json() as OkBody
    assert.equal(body.artifact_id, null)
    assert.equal(body.provider, "gemini")
    assert.equal(body.model, "gemini-2.5-flash-image")
    assert.equal(body.file.status, "ready")
    assert.equal(body.url, `/v1/files/${body.file.id}/serve`)
    // file row was inserted then updated with real stored_filename/path
    assert.equal(db.files.length, 1)
    assert.notEqual(db.files[0].stored_filename, "__pending__")
    assert.ok(db.files[0].storage_path.startsWith("files/"))
    assert.equal(db.artifacts.length, 0)
  } finally { await close() }
})

test("POST /v1/images/generate - explicit openai provider is honored", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/images/generate`, j({ prompt: "blue sphere", model: "openai" }))
    assert.equal(res.status, 201)
    const body = await res.json() as OkBody
    assert.equal(body.provider, "openai")
    assert.equal(body.model, "gpt-image-1")
  } finally { await close() }
})

test("POST /v1/images/generate - unknown model falls back to auto", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/images/generate`, j({ prompt: "green pyramid", model: "midjourney" }))
    assert.equal(res.status, 201)
    const body = await res.json() as OkBody
    // provider !== "openai" inside the mock → gemini
    assert.equal(body.provider, "gemini")
  } finally { await close() }
})

test("POST /v1/images/generate - custom size + all ids creates artifact → 201", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/images/generate`, j({
      prompt: "wide landscape!! @special #chars",
      size: "1792x1024",
      conversation_id: CONV_ID,
      project_id: PROJ_ID,
      message_id: MSG_ID,
    }))
    assert.equal(res.status, 201)
    const body = await res.json() as OkBody
    assert.ok(body.artifact_id, "artifact_id present when conversation_id supplied")
    assert.equal(db.artifacts.length, 1)
    assert.equal(db.artifacts[0].conversation_id, CONV_ID)
    assert.equal(db.artifacts[0].message_id, MSG_ID)
    assert.equal(db.artifacts[0].project_id, PROJ_ID)
    assert.ok(db.artifacts[0].title.startsWith("Image ·"))
    // sanitized + truncated filename (special chars stripped, spaces → _)
    assert.equal(db.files[0].conversation_id, CONV_ID)
    assert.equal(db.files[0].project_id, PROJ_ID)
    assert.ok(!db.files[0].original_filename.includes("@"))
  } finally { await close() }
})

test("POST /v1/images/generate - invalid ids are nulled, no artifact", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/images/generate`, j({
      prompt: "x",
      conversation_id: "not-a-uuid",
      project_id: "also-bad",
      message_id: "nope",
    }))
    assert.equal(res.status, 201)
    const body = await res.json() as OkBody
    assert.equal(body.artifact_id, null)
    assert.equal(db.files[0].conversation_id, null)
    assert.equal(db.files[0].project_id, null)
    assert.equal(db.artifacts.length, 0)
  } finally { await close() }
})

test("POST /v1/images/generate - prompt of only special chars → 'image' fallback name", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/images/generate`, j({ prompt: "!!!@@@###" }))
    assert.equal(res.status, 201)
    assert.equal(db.files[0].original_filename, "image.png")
  } finally { await close() }
})

// ── POST /v1/images/generate - provider error mapping ─────────────────────────
test("POST /v1/images/generate - provider 4xx is propagated", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/images/generate`, j({ prompt: "provider-4xx please" }))
    assert.equal(res.status, 429)
    const body = await res.json() as { error: string; provider: string }
    assert.equal(body.provider, "openai")
    assert.ok(body.error.includes("rate limited"))
    assert.equal(db.files.length, 0)
  } finally { await close() }
})

test("POST /v1/images/generate - provider error with status < 400 → 502", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/images/generate`, j({ prompt: "provider-upstream issue" }))
    assert.equal(res.status, 502)
    const body = await res.json() as { error: string; provider: string }
    assert.equal(body.provider, "auto")
  } finally { await close() }
})

test("POST /v1/images/generate - non-provider error → 500", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/images/generate`, j({ prompt: "provider-plain crash" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "plain non-provider failure")
  } finally { await close() }
})

// ── POST /v1/images/generate - persistence (db) error → 500 ──────────────────
test("POST /v1/images/generate - db error during persist → 500", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    // generateImage succeeds, then the first files insert throws.
    db.throwNext = true
    const res = await fetch(`${baseUrl}/v1/images/generate`, j({ prompt: "make a sunset" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

test("cleanup workspace tmp dir", () => {
  rmSync(WORKSPACE, { recursive: true, force: true })
})
