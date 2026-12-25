/**
 * Skills route tests (services/api/src/routes/skills.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), the skills sub-service module
 * (../lib/skills.js), node:fs/promises (writeFile/readFile), the
 * system-prompt cache, and the dynamically-imported visibility engine
 * (../lib/skills/agentskills-v1.js). Uses the REAL validation.js
 * (pure SLUG_REGEX / SKILL_TIERS) so validateSkillInput is exercised
 * against the actual regex + tier rules.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

// ── Row shapes ───────────────────────────────────────────────────────────────
interface SkillRow {
  id: string
  name: string
  slug: string
  description: string
  category: string | null
  instructions: string
  required_tools: string[]
  model_tier: string
  examples: Array<{ input: string; output: string }>
  version: number
  enabled: boolean
  file_path: string | null
  is_external: boolean
  source_path: string | null
  display_name: string | null
  requires_tools: string[] | null
  requires_toolsets: string[] | null
  fallback_for_tools: string[] | null
  fallback_for_toolsets: string[] | null
  requires_modes: string[] | null
  fallback_for_modes: string[] | null
}

function makeSkill(over: Partial<SkillRow> = {}): SkillRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    name: "code-review", slug: "code-review",
    description: "Reviews code", category: "dev",
    instructions: "Do the review", required_tools: [],
    model_tier: "any", examples: [], version: 1, enabled: true,
    file_path: "/app/skills/code-review.yaml", is_external: false,
    source_path: "/app/skills/code-review.yaml", display_name: "Code Review",
    requires_tools: null, requires_toolsets: null,
    fallback_for_tools: null, fallback_for_toolsets: null,
    requires_modes: null, fallback_for_modes: null,
    ...over,
  }
}

const db = {
  skills: [] as SkillRow[],
  tools: [] as string[],
  // call sinks for the skills.js mock
  synced: [] as string[],
  deleted: [] as string[],
  invalidated: [] as string[],
  written: [] as Array<{ path: string; content: string }>,
  // assertSkillWritable behaviour toggle (simulate external read-only)
  externalLocked: false,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // verifyToolsExist - tools lookup
      if (s.startsWith("SELECT name FROM tools WHERE name = ANY($1::text[])")) {
        const [names] = params as [string[]]
        const found = db.tools.filter((t) => names.includes(t))
        return { rows: found.map((name) => ({ name })) }
      }

      // POST dup-check - slug OR name
      if (s.startsWith("SELECT slug, name FROM skills WHERE slug = $1 OR name = $2")) {
        const [slug, name] = params as [string, string]
        const hit = db.skills.filter((x) => x.slug === slug || x.name === name)
        return { rows: hit.map((x) => ({ slug: x.slug, name: x.name })) }
      }

      // PUT name-conflict check
      if (s.startsWith("SELECT slug FROM skills WHERE name = $1 AND slug != $2")) {
        const [name, slug] = params as [string, string]
        const hit = db.skills.filter((x) => x.name === name && x.slug !== slug)
        return { rows: hit.map((x) => ({ slug: x.slug })) }
      }

      // include_hidden deep read
      if (s.startsWith("SELECT id, name, slug, description, category, required_tools, version, enabled, display_name")
        && s.includes("FROM skills")) {
        let rows = [...db.skills]
        if (s.includes("WHERE enabled = true")) rows = rows.filter((x) => x.enabled)
        return {
          rows: rows.map((r) => ({
            id: r.id, name: r.name, slug: r.slug, description: r.description, category: r.category,
            required_tools: r.required_tools, version: r.version, enabled: r.enabled,
            display_name: r.display_name,
            requires_tools: r.requires_tools, requires_toolsets: r.requires_toolsets,
            fallback_for_tools: r.fallback_for_tools, fallback_for_toolsets: r.fallback_for_toolsets,
            requires_modes: r.requires_modes, fallback_for_modes: r.fallback_for_modes,
          })),
        }
      }

      return { rows: [] }
    },
  },
})

// ../lib/skills.js - the sub-service the route delegates to. Backed by the
// same in-memory db arrays so route side-effects are observable.
mock.module("../lib/skills.js", {
  namedExports: {
    SKILLS_DIR: "/app/skills",
    getSkill: async (slug: string) => db.skills.find((x) => x.slug === slug) ?? null,
    listSkills: async (opts: { includeDisabled?: boolean } = {}) => {
      const rows = opts.includeDisabled ? db.skills : db.skills.filter((x) => x.enabled)
      return rows.map((r) => ({
        id: r.id, name: r.name, slug: r.slug, description: r.description,
        category: r.category, required_tools: r.required_tools, version: r.version, enabled: r.enabled,
      }))
    },
    searchSkills: async (q: string, limit = 5, opts: { includeDisabled?: boolean } = {}) => {
      const rows = (opts.includeDisabled ? db.skills : db.skills.filter((x) => x.enabled))
        .filter((x) => x.name.includes(q) || x.description.includes(q) || x.slug.includes(q))
        .slice(0, limit)
      return rows.map((r) => ({
        id: r.id, name: r.name, slug: r.slug, description: r.description,
        category: r.category, required_tools: r.required_tools, version: r.version, enabled: r.enabled,
      }))
    },
    syncSkill: async (slug: string) => { db.synced.push(slug) },
    deleteSkill: async (slug: string) => {
      const idx = db.skills.findIndex((x) => x.slug === slug)
      if (idx === -1) throw new Error("Skill not found")
      db.skills.splice(idx, 1)
      db.deleted.push(slug)
    },
    refreshAllSkills: async () => ({
      scanned_directories: [{ path: "/app/skills", resolved_path: "/app/skills", skill_count: db.skills.length, is_external: false }],
      collisions: [],
      added: [],
      updated: [],
      removed: [],
      duration_ms: 1,
    }),
    assertSkillWritable: async (slug: string) => {
      if (db.externalLocked) {
        const err = new Error(`skill is from an external read-only directory: /ext/${slug}.yaml`)
        ;(err as unknown as Record<string, number>).statusCode = 423
        throw err
      }
    },
    generateSkillYaml: () => "name: x\nslug: x\ndescription: x\n",
  },
})

// node:fs/promises - avoid touching the real /app/skills directory.
mock.module("node:fs/promises", {
  namedExports: {
    writeFile: async (path: string, content: string) => { db.written.push({ path, content }) },
    readFile: async () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }) },
    unlink: async () => {},
    readdir: async () => [],
    realpath: async (p: string) => p,
  },
})

// system-prompt cache - record invalidation triggers, no-op otherwise.
mock.module("../lib/prompt/system-prompt-cache.js", {
  namedExports: {
    invalidateAll: (trigger: string) => { db.invalidated.push(trigger) },
  },
})

// Dynamically imported by GET /v1/skills?include_hidden=true.
mock.module("../lib/skills/agentskills-v1.js", {
  namedExports: {
    isSkillVisible: (
      skill: { requires_modes?: string[] | null },
      ctx: { activeModes: string[] },
    ) => {
      const modes = new Set(ctx.activeModes)
      for (const m of skill.requires_modes ?? []) {
        if (!modes.has(m)) return { visible: false, reason: `requires mode '${m}' which is not active` }
      }
      return { visible: true }
    },
  },
})

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const skills = (await import(`../routes/skills.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(skills)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.skills = []; db.tools = []
  db.synced = []; db.deleted = []; db.invalidated = []; db.written = []
  db.externalLocked = false; db.throwNext = false
}

const SLUG = "code-review"
const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── GET /v1/skills ─────────────────────────────────────────────────────────
test("GET /v1/skills - default list returns enabled-only skills", async () => {
  reset()
  db.skills.push(makeSkill({ slug: "code-review", name: "code-review" }), makeSkill({ id: "22222222-1111-4111-8111-111111111111", slug: "disabled-one", name: "disabled-one", enabled: false }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills`)
    assert.equal(res.status, 200)
    const body = await res.json() as { skills: Array<{ slug: string }> }
    assert.equal(body.skills.length, 1)
    assert.equal(body.skills[0].slug, "code-review")
  } finally { await close() }
})

test("GET /v1/skills?include_disabled=true - includes disabled rows", async () => {
  reset()
  db.skills.push(makeSkill({ slug: "a", name: "a" }), makeSkill({ id: "22222222-1111-4111-8111-111111111111", slug: "b", name: "b", enabled: false }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills?include_disabled=true`)
    assert.equal(res.status, 200)
    const body = await res.json() as { skills: unknown[] }
    assert.equal(body.skills.length, 2)
  } finally { await close() }
})

test("GET /v1/skills?include_hidden=true - splits visible/hidden via engine", async () => {
  reset()
  db.skills.push(
    makeSkill({ slug: "always", name: "always" }),
    makeSkill({ id: "22222222-1111-4111-8111-111111111111", slug: "gated", name: "gated", requires_modes: ["private"] }),
  )
  const { baseUrl, close } = await startApp()
  try {
    // default privacy = preferred → activeModes ["cloud"] → gated is hidden
    const res = await fetch(`${baseUrl}/v1/skills?include_hidden=true`)
    assert.equal(res.status, 200)
    const body = await res.json() as { skills: Array<{ slug: string }>; hidden: Array<{ slug: string; hide_reason?: string }> }
    assert.equal(body.skills.length, 1)
    assert.equal(body.skills[0].slug, "always")
    assert.equal(body.hidden.length, 1)
    assert.equal(body.hidden[0].slug, "gated")
    assert.ok(body.hidden[0].hide_reason)

    // privacy=required → activeModes ["private"] → gated becomes visible
    const res2 = await fetch(`${baseUrl}/v1/skills?include_hidden=true&privacy=required`)
    const body2 = await res2.json() as { skills: unknown[]; hidden: unknown[] }
    assert.equal(body2.skills.length, 2)
    assert.equal(body2.hidden.length, 0)
  } finally { await close() }
})

test("GET /v1/skills - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    // throwNext only fires on a direct query() call, so exercise the
    // include_hidden path (which calls query) to trigger the 500 branch.
    const res = await fetch(`${baseUrl}/v1/skills?include_hidden=true`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── GET /v1/skills/search ────────────────────────────────────────────────────
test("GET /v1/skills/search - missing q → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/search`)
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("q query parameter"))
  } finally { await close() }
})

test("GET /v1/skills/search - returns matching results", async () => {
  reset()
  db.skills.push(makeSkill({ slug: "code-review", name: "code-review", description: "Reviews code" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/search?q=code&limit=3`)
    assert.equal(res.status, 200)
    const body = await res.json() as { results: Array<{ slug: string }> }
    assert.equal(body.results.length, 1)
    assert.equal(body.results[0].slug, "code-review")
  } finally { await close() }
})

// ── GET /v1/skills/:slug ─────────────────────────────────────────────────────
test("GET /v1/skills/:slug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}`)
    assert.equal(res.status, 404)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "Skill not found")
  } finally { await close() }
})

test("GET /v1/skills/:slug - success returns the row", async () => {
  reset()
  db.skills.push(makeSkill({ slug: SLUG, name: SLUG }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}`)
    assert.equal(res.status, 200)
    const body = await res.json() as { slug: string }
    assert.equal(body.slug, SLUG)
  } finally { await close() }
})

// ── POST /v1/skills ──────────────────────────────────────────────────────────
test("POST /v1/skills - missing required fields → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills`, j({ name: "x" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("are required"))
  } finally { await close() }
})

test("POST /v1/skills - invalid slug → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills`, j({ name: "X", slug: "BadSlug!", description: "d", instructions: "i" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("slug must be"))
  } finally { await close() }
})

test("POST /v1/skills - invalid model_tier → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills`, j({ name: "X", slug: "good-slug", description: "d", instructions: "i", model_tier: "ludicrous" }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("model_tier must be one of"))
  } finally { await close() }
})

test("POST /v1/skills - duplicate slug → 409", async () => {
  reset()
  db.skills.push(makeSkill({ slug: "good-slug", name: "Existing" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills`, j({ name: "Fresh", slug: "good-slug", description: "d", instructions: "i" }))
    assert.equal(res.status, 409)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("slug already exists"))
  } finally { await close() }
})

test("POST /v1/skills - missing required tool → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills`, j({ name: "X", slug: "good-slug", description: "d", instructions: "i", required_tools: ["ghost-tool"] }))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("does not exist"))
  } finally { await close() }
})

test("POST /v1/skills - success → 201 (writes file, syncs, invalidates)", async () => {
  reset()
  db.tools.push("Bash")
  const { baseUrl, close } = await startApp()
  try {
    const created = makeSkill({ slug: "good-slug", name: "Good", required_tools: ["Bash"] })
    // skills.js getSkill resolves from db.skills; pre-seed the row the route
    // will read back after syncSkill (the route does not insert directly).
    db.skills.push(created)
    const res = await fetch(`${baseUrl}/v1/skills`, j({ name: "Brand New", slug: "another-slug", description: "d", instructions: "i", required_tools: ["Bash"] }))
    assert.equal(res.status, 201)
    assert.equal(db.written.length, 1)
    assert.equal(db.synced.includes("another-slug"), true)
    assert.equal(db.invalidated.includes("skill_user_change"), true)
  } finally { await close() }
})

test("POST /v1/skills - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills`, j({ name: "X", slug: "good-slug", description: "d", instructions: "i" }))
    assert.equal(res.status, 500)
  } finally { await close() }
})

// ── PUT /v1/skills/:slug ─────────────────────────────────────────────────────
test("PUT /v1/skills/:slug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}`, j({ description: "new" }, "PUT"))
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("PUT /v1/skills/:slug - external read-only → 423", async () => {
  reset()
  db.skills.push(makeSkill({ slug: SLUG, name: SLUG }))
  db.externalLocked = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}`, j({ description: "new" }, "PUT"))
    assert.equal(res.status, 423)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("external read-only"))
  } finally { await close() }
})

test("PUT /v1/skills/:slug - invalid description → 400", async () => {
  reset()
  db.skills.push(makeSkill({ slug: SLUG, name: SLUG }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}`, j({ description: "" }, "PUT"))
    assert.equal(res.status, 400)
  } finally { await close() }
})

test("PUT /v1/skills/:slug - name conflict → 409", async () => {
  reset()
  db.skills.push(
    makeSkill({ slug: SLUG, name: "code-review" }),
    makeSkill({ id: "22222222-1111-4111-8111-111111111111", slug: "other", name: "Taken Name" }),
  )
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}`, j({ name: "Taken Name" }, "PUT"))
    assert.equal(res.status, 409)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("name already exists"))
  } finally { await close() }
})

test("PUT /v1/skills/:slug - missing required tool → 400", async () => {
  reset()
  db.skills.push(makeSkill({ slug: SLUG, name: SLUG }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}`, j({ required_tools: ["ghost-tool"] }, "PUT"))
    assert.equal(res.status, 400)
    const body = await res.json() as { error: string }
    assert.ok(body.error.includes("does not exist"))
  } finally { await close() }
})

test("PUT /v1/skills/:slug - success (readFile falls back to DB) → 200", async () => {
  reset()
  db.skills.push(makeSkill({ slug: SLUG, name: "code-review", description: "old" }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}`, j({ description: "updated desc" }, "PUT"))
    assert.equal(res.status, 200)
    assert.equal(db.written.length, 1)
    assert.equal(db.synced.includes(SLUG), true)
    assert.equal(db.invalidated.includes("skill_user_change"), true)
  } finally { await close() }
})

// ── POST /v1/skills/:slug/enable ─────────────────────────────────────────────
test("POST /v1/skills/:slug/enable - external read-only → 423", async () => {
  reset()
  db.externalLocked = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}/enable`, { method: "POST" })
    assert.equal(res.status, 423)
  } finally { await close() }
})

test("POST /v1/skills/:slug/enable - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}/enable`, { method: "POST" })
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("POST /v1/skills/:slug/enable - success → 200 (writes + syncs)", async () => {
  reset()
  db.skills.push(makeSkill({ slug: SLUG, name: SLUG, enabled: false }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}/enable`, { method: "POST" })
    assert.equal(res.status, 200)
    assert.equal(db.written.length, 1)
    assert.equal(db.synced.includes(SLUG), true)
    assert.equal(db.invalidated.includes("skill_user_change"), true)
  } finally { await close() }
})

// ── POST /v1/skills/:slug/disable ────────────────────────────────────────────
test("POST /v1/skills/:slug/disable - external read-only → 423", async () => {
  reset()
  db.externalLocked = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}/disable`, { method: "POST" })
    assert.equal(res.status, 423)
  } finally { await close() }
})

test("POST /v1/skills/:slug/disable - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}/disable`, { method: "POST" })
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("POST /v1/skills/:slug/disable - success → 200", async () => {
  reset()
  db.skills.push(makeSkill({ slug: SLUG, name: SLUG, enabled: true }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}/disable`, { method: "POST" })
    assert.equal(res.status, 200)
    assert.equal(db.synced.includes(SLUG), true)
  } finally { await close() }
})

// ── DELETE /v1/skills/:slug ──────────────────────────────────────────────────
test("DELETE /v1/skills/:slug - external read-only → 423", async () => {
  reset()
  db.skills.push(makeSkill({ slug: SLUG, name: SLUG }))
  db.externalLocked = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}`, { method: "DELETE" })
    assert.equal(res.status, 423)
  } finally { await close() }
})

test("DELETE /v1/skills/:slug - not found → 404", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}`, { method: "DELETE" })
    assert.equal(res.status, 404)
  } finally { await close() }
})

test("DELETE /v1/skills/:slug - success → 200 (deletes + invalidates)", async () => {
  reset()
  db.skills.push(makeSkill({ slug: SLUG, name: SLUG }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/${SLUG}`, { method: "DELETE" })
    assert.equal(res.status, 200)
    const body = await res.json() as { deleted: boolean; slug: string }
    assert.equal(body.deleted, true)
    assert.equal(body.slug, SLUG)
    assert.equal(db.skills.length, 0)
    assert.equal(db.invalidated.includes("skill_user_change"), true)
  } finally { await close() }
})

// ── POST /v1/skills/refresh ──────────────────────────────────────────────────
test("POST /v1/skills/refresh - returns scan summary → 200", async () => {
  reset()
  db.skills.push(makeSkill({ slug: SLUG, name: SLUG }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/skills/refresh`, { method: "POST" })
    assert.equal(res.status, 200)
    const body = await res.json() as { scanned_directories: unknown[]; added: unknown[]; duration_ms: number }
    assert.ok(Array.isArray(body.scanned_directories))
    assert.equal(typeof body.duration_ms, "number")
  } finally { await close() }
})
