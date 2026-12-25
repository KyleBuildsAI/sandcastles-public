/**
 * Projects route tests (services/api/src/routes/projects.ts).
 *
 * Harness mirrors wallets-routes.test.ts / lifecycle-routes.test.ts:
 * mount the Router on a bare Express app, hit it with native fetch on
 * a random port. Mocks db.js with an in-memory SQL-matching fake.
 *
 * Filesystem is NOT mocked - instead PROJECTS_DIR points at a real
 * mkdtemp() temp directory (the established codebase idiom from
 * extract.test.ts). This exercises the REAL ensureProjectFolder,
 * resolveProjectFile (traversal guard), directory-walking, MIME
 * lookup, and text/binary detection helpers for free.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

// ── Shared in-memory DB ──────────────────────────────────────────────────────
interface ProjectRow {
  id: string; name: string; slug: string; description: string | null;
  memory_scope: string; folder_path: string | null;
  created_at: string; updated_at: string;
}
interface ConversationRow {
  id: string; project_id: string | null; title: string | null; updated_at: string;
}
interface MessageRow { id: string; conversation_id: string }
interface TaskRow {
  id: string; project_id: string | null; status: string; input_message: string;
  model_used: string | null; created_at: string; completed_at: string | null;
}

function makeProject(over: Partial<ProjectRow> = {}): ProjectRow {
  return {
    id: "p-1", name: "Demo", slug: "demo", description: null,
    memory_scope: "isolated", folder_path: null,
    created_at: "2026-05-01T00:00:00Z", updated_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

const db = {
  projects: [] as ProjectRow[],
  conversations: [] as ConversationRow[],
  messages: [] as MessageRow[],
  tasks: [] as TaskRow[],
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // INSERT INTO projects ... RETURNING ...
      if (s.startsWith("INSERT INTO projects")) {
        const [name, slug, description, memory_scope, folder_path] =
          params as [string, string, string | null, string, string | null]
        if (db.projects.some((p) => p.name === name || p.slug === slug)) {
          throw new Error('duplicate key value violates unique constraint "projects_slug_key"')
        }
        const row = makeProject({
          id: `p-${db.projects.length + 1}`, name, slug,
          description: description ?? null, memory_scope, folder_path,
        })
        db.projects.push(row)
        return { rows: [row] }
      }

      // List: SELECT ... FROM projects ORDER BY name
      if (s.startsWith("SELECT") && s.includes("FROM projects ORDER BY name")) {
        return { rows: [...db.projects].sort((a, b) => a.name.localeCompare(b.name)) }
      }

      // GET /:slug/files - SELECT folder_path FROM projects WHERE slug = $1
      if (s.startsWith("SELECT folder_path FROM projects WHERE slug = $1")) {
        const [slug] = params as [string]
        const p = db.projects.find((x) => x.slug === slug)
        return { rows: p ? [{ folder_path: p.folder_path }] : [] }
      }

      // GET /:slug and /:slug/detail - SELECT full row FROM projects WHERE slug = $1
      if (s.startsWith("SELECT id, name, slug") && s.includes("FROM projects WHERE slug = $1")) {
        const [slug] = params as [string]
        const p = db.projects.find((x) => x.slug === slug)
        return { rows: p ? [p] : [] }
      }

      // /:slug/detail - conversations with message_count
      if (s.includes("FROM conversations c") && s.includes("LEFT JOIN")) {
        const [projectId] = params as [string]
        const rows = db.conversations
          .filter((c) => c.project_id === projectId)
          .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
          .map((c) => ({
            id: c.id, title: c.title, updated_at: c.updated_at,
            message_count: String(db.messages.filter((m) => m.conversation_id === c.id).length),
          }))
        return { rows }
      }

      // /:slug/detail - tasks
      if (s.startsWith("SELECT id, status, input_message") && s.includes("FROM tasks")) {
        const [projectId] = params as [string]
        const rows = db.tasks
          .filter((t) => t.project_id === projectId)
          .sort((a, b) => b.created_at.localeCompare(a.created_at))
        return { rows }
      }

      // PUT /:slug - UPDATE projects SET ... WHERE slug = $N RETURNING *
      if (s.startsWith("UPDATE projects SET") && s.includes("RETURNING")) {
        const slug = params[params.length - 1] as string
        const p = db.projects.find((x) => x.slug === slug)
        if (!p) return { rows: [] }
        const setPart = s.substring(s.indexOf("SET") + 3, s.indexOf("WHERE"))
        for (const frag of setPart.split(",")) {
          const m = frag.trim().match(/^(\w+) = \$(\d+)$/)
          if (m) (p as unknown as Record<string, unknown>)[m[1]] = params[parseInt(m[2], 10) - 1]
          else if (frag.trim().startsWith("updated_at")) p.updated_at = "2026-05-02T00:00:00Z"
        }
        return { rows: [p] }
      }

      return { rows: [] }
    },
  },
})

// ── App harness (verbatim copy of wallets-routes.test.ts, path swapped) ──────
async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const projects = (await import(`../routes/projects.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(projects)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.projects = []; db.conversations = []; db.messages = []; db.tasks = []; db.throwNext = false
}

const BAD_SLUG = "X"          // uppercase → fails SLUG_REGEX
const j = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── POST /v1/projects ─────────────────────────────────────────────────────────
test("POST /v1/projects - success creates folder + row → 201", async () => {
  reset()
  const projectsDir = await mkdtemp(join(tmpdir(), "sc-projects-"))
  process.env.PROJECTS_DIR = projectsDir
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects`, j({ name: "My Proj", slug: "my-proj", description: "d", memory_scope: "shared" }))
    assert.equal(res.status, 201)
    const body = await res.json() as { slug: string; folder_path: string | null; memory_scope: string }
    assert.equal(body.slug, "my-proj")
    assert.equal(body.memory_scope, "shared")
    assert.ok(body.folder_path && body.folder_path.endsWith("my-proj"), "folder_path points into PROJECTS_DIR")
    assert.equal(db.projects.length, 1)
  } finally { await close(); await rm(projectsDir, { recursive: true, force: true }) }
})

test("POST /v1/projects - missing name/slug → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/projects`, j({ slug: "ok-slug" }))).status, 400)
    assert.equal((await fetch(`${baseUrl}/v1/projects`, j({ name: "Only Name" }))).status, 400)
  } finally { await close() }
})

test("POST /v1/projects - invalid slug → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects`, j({ name: "N", slug: "Bad Slug!" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.match(body.error, /slug must be/)
  } finally { await close() }
})

test("POST /v1/projects - duplicate slug → 409", async () => {
  reset()
  const projectsDir = await mkdtemp(join(tmpdir(), "sc-projects-"))
  process.env.PROJECTS_DIR = projectsDir
  const { baseUrl, close } = await startApp()
  try {
    await fetch(`${baseUrl}/v1/projects`, j({ name: "Dup", slug: "dup-slug" }))
    const res = await fetch(`${baseUrl}/v1/projects`, j({ name: "Dup2", slug: "dup-slug" }))
    assert.equal(res.status, 409)
  } finally { await close(); await rm(projectsDir, { recursive: true, force: true }) }
})

test("POST /v1/projects - db error (non-unique) → 500", async () => {
  reset()
  const projectsDir = await mkdtemp(join(tmpdir(), "sc-projects-"))
  process.env.PROJECTS_DIR = projectsDir
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects`, j({ name: "Boom", slug: "boom-slug" }))
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close(); await rm(projectsDir, { recursive: true, force: true }) }
})

// ── GET /v1/projects ──────────────────────────────────────────────────────────
test("GET /v1/projects - lists projects ordered by name", async () => {
  reset()
  db.projects.push(makeProject({ id: "p-1", name: "Zeta", slug: "zeta" }))
  db.projects.push(makeProject({ id: "p-2", name: "Alpha", slug: "alpha" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects`)
    assert.equal(res.status, 200)
    const body = await res.json() as { projects: Array<{ name: string }> }
    assert.equal(body.projects.length, 2)
    assert.equal(body.projects[0].name, "Alpha")
  } finally { await close() }
})

test("GET /v1/projects - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects`)).status, 500) } finally { await close() }
})

// ── GET /v1/projects/:slug/files ──────────────────────────────────────────────
test("GET /v1/projects/:slug/files - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/nope/files`)).status, 404) } finally { await close() }
})

test("GET /v1/projects/:slug/files - null folder_path → empty entries", async () => {
  reset()
  db.projects.push(makeProject({ slug: "nofolder", folder_path: null }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/nofolder/files`)
    assert.equal(res.status, 200)
    const body = await res.json() as { folder_path: string | null; entries: unknown[] }
    assert.equal(body.folder_path, null)
    assert.equal(body.entries.length, 0)
  } finally { await close() }
})

test("GET /v1/projects/:slug/files - walks dir tree with files + subdir children", async () => {
  reset()
  const folder = await mkdtemp(join(tmpdir(), "sc-files-"))
  await writeFile(join(folder, "top.txt"), "hello")
  await mkdir(join(folder, "src"), { recursive: true })
  await writeFile(join(folder, "src", "index.js"), "console.log(1)")
  db.projects.push(makeProject({ slug: "walk", folder_path: folder }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/walk/files`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      folder_path: string
      entries: Array<{ name: string; type: string; size?: number; children?: Array<{ name: string; size: number }> }>
    }
    assert.equal(body.folder_path, folder)
    const dir = body.entries.find((e) => e.type === "dir" && e.name === "src")
    assert.ok(dir, "src dir present")
    assert.equal(dir!.children!.length, 1)
    assert.equal(dir!.children![0].name, "index.js")
    const file = body.entries.find((e) => e.type === "file" && e.name === "top.txt")
    assert.ok(file, "top.txt present")
    assert.equal(file!.size, 5)
  } finally { await close(); await rm(folder, { recursive: true, force: true }) }
})

test("GET /v1/projects/:slug/files - folder missing on disk → empty entries", async () => {
  reset()
  db.projects.push(makeProject({ slug: "ghost", folder_path: join(tmpdir(), "sc-does-not-exist-zzz") }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/ghost/files`)
    assert.equal(res.status, 200)
    const body = await res.json() as { entries: unknown[] }
    assert.equal(body.entries.length, 0)
  } finally { await close() }
})

test("GET /v1/projects/:slug/files - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/x/files`)).status, 500) } finally { await close() }
})

// ── GET /v1/projects/:slug/detail ─────────────────────────────────────────────
test("GET /v1/projects/:slug/detail - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/nope/detail`)).status, 404) } finally { await close() }
})

test("GET /v1/projects/:slug/detail - metadata + conversations + tasks + files", async () => {
  reset()
  const folder = await mkdtemp(join(tmpdir(), "sc-detail-"))
  await writeFile(join(folder, "readme.md"), "# hi")
  await mkdir(join(folder, "data"), { recursive: true })
  await writeFile(join(folder, "data", "x.csv"), "a,b")
  db.projects.push(makeProject({ id: "p-9", slug: "full", folder_path: folder }))
  db.conversations.push({ id: "c-1", project_id: "p-9", title: "Chat", updated_at: "2026-05-02T00:00:00Z" })
  db.messages.push({ id: "m-1", conversation_id: "c-1" }, { id: "m-2", conversation_id: "c-1" })
  db.tasks.push({ id: "t-1", project_id: "p-9", status: "done", input_message: "go", model_used: "fast", created_at: "2026-05-02T00:00:00Z", completed_at: "2026-05-02T01:00:00Z" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/full/detail`)
    assert.equal(res.status, 200)
    const body = await res.json() as {
      slug: string
      conversations: Array<{ id: string; message_count: number }>
      tasks: Array<{ id: string }>
      files: Array<{ name: string; type: string }>
    }
    assert.equal(body.slug, "full")
    assert.equal(body.conversations.length, 1)
    assert.equal(body.conversations[0].message_count, 2)
    assert.equal(body.tasks.length, 1)
    assert.ok(body.files.some((f) => f.type === "dir" && f.name === "data"))
    assert.ok(body.files.some((f) => f.type === "file" && f.name === "readme.md"))
  } finally { await close(); await rm(folder, { recursive: true, force: true }) }
})

test("GET /v1/projects/:slug/detail - null folder yields empty files", async () => {
  reset()
  db.projects.push(makeProject({ id: "p-3", slug: "nofiles", folder_path: null }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/nofiles/detail`)
    assert.equal(res.status, 200)
    const body = await res.json() as { files: unknown[] }
    assert.equal(body.files.length, 0)
  } finally { await close() }
})

test("GET /v1/projects/:slug/detail - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/x/detail`)).status, 500) } finally { await close() }
})

// ── GET /v1/projects/:slug ────────────────────────────────────────────────────
test("GET /v1/projects/:slug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/nope`)).status, 404) } finally { await close() }
})

test("GET /v1/projects/:slug - success returns row", async () => {
  reset()
  db.projects.push(makeProject({ slug: "demo", name: "Demo" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/demo`)
    assert.equal(res.status, 200)
    const body = await res.json() as { slug: string; name: string }
    assert.equal(body.slug, "demo")
    assert.equal(body.name, "Demo")
  } finally { await close() }
})

test("GET /v1/projects/:slug - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/demo`)).status, 500) } finally { await close() }
})

// ── PUT /v1/projects/:slug ────────────────────────────────────────────────────
test("PUT /v1/projects/:slug - no fields → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/demo`, { ...j({}), method: "PUT" })
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("PUT /v1/projects/:slug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/missing`, { ...j({ name: "New" }), method: "PUT" })
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("PUT /v1/projects/:slug - updates name + description + memory_scope", async () => {
  reset()
  db.projects.push(makeProject({ slug: "edit", name: "Old", description: null, memory_scope: "isolated" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/edit`, { ...j({ name: "New", description: "desc", memory_scope: "shared" }), method: "PUT" })
    assert.equal(res.status, 200)
    const body = await res.json() as { name: string; description: string; memory_scope: string }
    assert.equal(body.name, "New")
    assert.equal(db.projects[0].name, "New")
    assert.equal(db.projects[0].description, "desc")
    assert.equal(db.projects[0].memory_scope, "shared")
  } finally { await close() }
})

test("PUT /v1/projects/:slug - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/edit`, { ...j({ name: "New" }), method: "PUT" })
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── GET /v1/projects/:slug/file ───────────────────────────────────────────────
test("GET /v1/projects/:slug/file - invalid slug → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/${BAD_SLUG}/file?path=a.txt`)).status, 400) } finally { await close() }
})

test("GET /v1/projects/:slug/file - missing ?path → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/demo/file`)).status, 400) } finally { await close() }
})

test("GET /v1/projects/:slug/file - project missing/no folder → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/projects/demo/file?path=a.txt`)).status, 404)
    db.projects.push(makeProject({ slug: "nf", folder_path: null }))
    assert.equal((await fetch(`${baseUrl}/v1/projects/nf/file?path=a.txt`)).status, 404)
  } finally { await close() }
})

test("GET /v1/projects/:slug/file - traversal escape → 404", async () => {
  reset()
  const folder = await mkdtemp(join(tmpdir(), "sc-file-"))
  db.projects.push(makeProject({ slug: "esc", folder_path: folder }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/esc/file?path=${encodeURIComponent("../../etc/passwd")}`)
    assert.equal(res.status, 404)
  } finally { await close(); await rm(folder, { recursive: true, force: true }) }
})

test("GET /v1/projects/:slug/file - text file returns utf-8 text", async () => {
  reset()
  const folder = await mkdtemp(join(tmpdir(), "sc-file-"))
  await writeFile(join(folder, "note.md"), "# Title")
  db.projects.push(makeProject({ slug: "txt", folder_path: folder }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/txt/file?path=note.md`)
    assert.equal(res.status, 200)
    const body = await res.json() as { text: string | null; content_b64: string | null; mime: string; is_previewable: boolean; truncated: boolean }
    assert.equal(body.text, "# Title")
    assert.equal(body.content_b64, null)
    assert.equal(body.is_previewable, true)
    assert.equal(body.truncated, false)
    assert.match(body.mime, /text\/markdown/)
  } finally { await close(); await rm(folder, { recursive: true, force: true }) }
})

test("GET /v1/projects/:slug/file - binary file returns base64", async () => {
  reset()
  const folder = await mkdtemp(join(tmpdir(), "sc-file-"))
  await writeFile(join(folder, "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  db.projects.push(makeProject({ slug: "bin", folder_path: folder }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/bin/file?path=pic.png`)
    assert.equal(res.status, 200)
    const body = await res.json() as { text: string | null; content_b64: string | null; mime: string; is_previewable: boolean }
    assert.equal(body.text, null)
    assert.ok(body.content_b64 && body.content_b64.length > 0, "base64 content present")
    assert.equal(body.mime, "image/png")
    assert.equal(body.is_previewable, false)
  } finally { await close(); await rm(folder, { recursive: true, force: true }) }
})

test("GET /v1/projects/:slug/file - file not on disk → 404", async () => {
  reset()
  const folder = await mkdtemp(join(tmpdir(), "sc-file-"))
  db.projects.push(makeProject({ slug: "empty", folder_path: folder }))
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/projects/empty/file?path=missing.txt`)).status, 404)
  } finally { await close(); await rm(folder, { recursive: true, force: true }) }
})

test("GET /v1/projects/:slug/file - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/demo/file?path=a.txt`)).status, 500) } finally { await close() }
})

// ── GET /v1/projects/:slug/serve ──────────────────────────────────────────────
test("GET /v1/projects/:slug/serve - invalid slug → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/${BAD_SLUG}/serve?path=a.txt`)).status, 400) } finally { await close() }
})

test("GET /v1/projects/:slug/serve - missing ?path → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/demo/serve`)).status, 400) } finally { await close() }
})

test("GET /v1/projects/:slug/serve - project missing → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/demo/serve?path=a.txt`)).status, 404) } finally { await close() }
})

test("GET /v1/projects/:slug/serve - traversal escape → 404", async () => {
  reset()
  const folder = await mkdtemp(join(tmpdir(), "sc-serve-"))
  db.projects.push(makeProject({ slug: "sesc", folder_path: folder }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/sesc/serve?path=${encodeURIComponent("../secret")}`)
    assert.equal(res.status, 404)
  } finally { await close(); await rm(folder, { recursive: true, force: true }) }
})

test("GET /v1/projects/:slug/serve - html sends file with security headers", async () => {
  reset()
  const folder = await mkdtemp(join(tmpdir(), "sc-serve-"))
  await writeFile(join(folder, "page.html"), "<h1>hi</h1>")
  db.projects.push(makeProject({ slug: "serve", folder_path: folder }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/serve/serve?path=page.html`)
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type") ?? "", /text\/html/)
    assert.equal(res.headers.get("x-frame-options"), "SAMEORIGIN")
    assert.equal(res.headers.get("x-content-type-options"), "nosniff")
    const text = await res.text()
    assert.match(text, /<h1>hi<\/h1>/)
  } finally { await close(); await rm(folder, { recursive: true, force: true }) }
})

test("GET /v1/projects/:slug/serve - non-html file served without X-Frame-Options", async () => {
  reset()
  const folder = await mkdtemp(join(tmpdir(), "sc-serve-"))
  await writeFile(join(folder, "data.json"), '{"k":1}')
  db.projects.push(makeProject({ slug: "json", folder_path: folder }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/projects/json/serve?path=data.json`)
    assert.equal(res.status, 200)
    assert.match(res.headers.get("content-type") ?? "", /application\/json/)
    assert.equal(res.headers.get("x-frame-options"), null)
    assert.equal(res.headers.get("x-content-type-options"), "nosniff")
  } finally { await close(); await rm(folder, { recursive: true, force: true }) }
})

test("GET /v1/projects/:slug/serve - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try { assert.equal((await fetch(`${baseUrl}/v1/projects/demo/serve?path=a.txt`)).status, 500) } finally { await close() }
})
