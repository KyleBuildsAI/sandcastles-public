/**
 * Profile route tests (services/api/src/routes/profile.ts).
 *
 * Harness mirrors wallets-routes.test.ts: mount the Router on a bare
 * Express app, hit it with native fetch on a random port. Mocks db.js
 * (in-memory SQL-matching fake), avatar-gen.js (dynamic import in the
 * generate handler) and node:fs (writeFileSync/mkdirSync/existsSync used
 * by the upload handler). The reverse-geocode handler talks to Nominatim
 * via global fetch, so globalThis.fetch is swapped per test.
 */
import { test, mock } from "node:test"
import assert from "node:assert/strict"
import express from "express"
import type { AddressInfo } from "node:net"
import type { Server } from "node:http"

// ── Row shapes ───────────────────────────────────────────────────────────────
interface ProfileRow {
  username: string
  avatar_url: string | null
  avatar_prompt: string | null
  context_inject_datetime: boolean
  context_inject_location: boolean
  context_verbosity: string
}

interface LocationRow {
  label: string | null
  city: string | null
  region: string | null
  country: string | null
  latitude: string | null
  longitude: string | null
  timezone: string
  updated_at: string
}

function makeProfile(over: Partial<ProfileRow> = {}): ProfileRow {
  return {
    username: "Alex",
    avatar_url: null,
    avatar_prompt: null,
    context_inject_datetime: true,
    context_inject_location: true,
    context_verbosity: "minimal",
    ...over,
  }
}

function makeLocation(over: Partial<LocationRow> = {}): LocationRow {
  return {
    label: null,
    city: null,
    region: null,
    country: null,
    latitude: null,
    longitude: null,
    timezone: "America/Los_Angeles",
    updated_at: "2026-05-01T00:00:00Z",
    ...over,
  }
}

const db = {
  profile: null as ProfileRow | null,
  location: null as LocationRow | null,
  // write sinks for the fs mock
  written: [] as Array<{ path: string; bytes: number }>,
  mkdirCalls: 0,
  throwNext: false,
}

mock.module("../lib/db.js", {
  defaultExport: { end: async () => {} },
  namedExports: {
    pool: { end: async () => {} },
    query: async (sql: string, params: unknown[] = []) => {
      if (db.throwNext) { db.throwNext = false; throw new Error("boom db") }
      const s = sql.replace(/\s+/g, " ").trim()

      // ── GET profile ────────────────────────────────────────────────
      if (s.startsWith("SELECT username, avatar_url, avatar_prompt") && s.includes("FROM user_profile WHERE id = 1")) {
        return { rows: db.profile ? [{
          username: db.profile.username,
          avatar_url: db.profile.avatar_url,
          avatar_prompt: db.profile.avatar_prompt,
          context_inject_datetime: db.profile.context_inject_datetime,
          context_inject_location: db.profile.context_inject_location,
          context_verbosity: db.profile.context_verbosity,
        }] : [] }
      }
      // ── avatar/generate profile probe ──────────────────────────────
      if (s.startsWith("SELECT username, avatar_prompt FROM user_profile WHERE id = 1")) {
        return { rows: db.profile ? [{ username: db.profile.username, avatar_prompt: db.profile.avatar_prompt }] : [] }
      }
      // ── PUT profile ────────────────────────────────────────────────
      if (s.startsWith("UPDATE user_profile SET") && s.includes("RETURNING username, avatar_url, context_inject_datetime")) {
        if (!db.profile) db.profile = makeProfile()
        const setPart = s.substring(s.indexOf("SET") + 3, s.indexOf("WHERE"))
        for (const frag of setPart.split(",")) {
          const m = frag.trim().match(/^(\w+) = \$(\d+)$/)
          if (m) (db.profile as unknown as Record<string, unknown>)[m[1]] = params[parseInt(m[2], 10) - 1]
        }
        return { rows: [{
          username: db.profile.username,
          avatar_url: db.profile.avatar_url,
          context_inject_datetime: db.profile.context_inject_datetime,
          context_inject_location: db.profile.context_inject_location,
          context_verbosity: db.profile.context_verbosity,
        }] }
      }
      // ── avatar/generate UPDATE ─────────────────────────────────────
      if (s.startsWith("UPDATE user_profile SET avatar_url = $1, avatar_prompt = $2")) {
        if (!db.profile) db.profile = makeProfile()
        const [url, prompt] = params as [string, string]
        db.profile.avatar_url = url
        db.profile.avatar_prompt = prompt
        return { rows: [] }
      }
      // ── avatar/upload UPDATE ───────────────────────────────────────
      if (s.startsWith("UPDATE user_profile SET avatar_url = $1, updated_at = NOW() WHERE id = 1")) {
        if (!db.profile) db.profile = makeProfile()
        db.profile.avatar_url = params[0] as string
        return { rows: [] }
      }
      // ── DELETE avatar (clear) ──────────────────────────────────────
      if (s.startsWith("UPDATE user_profile SET avatar_url = NULL")) {
        if (db.profile) db.profile.avatar_url = null
        return { rows: [] }
      }
      // ── GET location ───────────────────────────────────────────────
      if (s.startsWith("SELECT label, city, region, country, latitude, longitude, timezone, updated_at FROM user_location WHERE id = 1")) {
        return { rows: db.location ? [{ ...db.location }] : [] }
      }
      // ── PUT location ───────────────────────────────────────────────
      if (s.startsWith("UPDATE user_location SET") && s.includes("RETURNING label, city, region, country")) {
        if (!db.location) db.location = makeLocation()
        const setPart = s.substring(s.indexOf("SET") + 3, s.indexOf("WHERE"))
        for (const frag of setPart.split(",")) {
          const m = frag.trim().match(/^(\w+) = \$(\d+)$/)
          if (m) (db.location as unknown as Record<string, unknown>)[m[1]] = params[parseInt(m[2], 10) - 1]
        }
        return { rows: [{ ...db.location }] }
      }

      return { rows: [] }
    },
  },
})

// avatar-gen.js - dynamically imported by POST /v1/profile/avatar/generate
mock.module("../lib/avatar-gen.js", {
  namedExports: {
    generateAvatar: async (_slug: string, _prompt: string, model = "fast") => ({
      url: "/avatars/user-profile.png",
      path: "/workspace/avatars/user-profile.png",
      provider: String(model),
    }),
  },
})

// fs - used directly by the route (upload handler) and avatar-gen, both
// via `from "fs"`. Keep it in-memory so the upload happy path doesn't
// touch the real disk.
mock.module("fs", {
  namedExports: {
    existsSync: () => true,
    mkdirSync: () => { db.mkdirCalls += 1; return undefined },
    writeFileSync: (path: string, data: Buffer | string) => {
      db.written.push({ path, bytes: typeof data === "string" ? data.length : data.length })
    },
  },
})

// ── global fetch swap (reverse-geocode hits Nominatim) ───────────────────────
// The route's reverse-geocode handler calls global fetch against Nominatim.
// Our test client ALSO uses global fetch to hit the Express server on
// 127.0.0.1, so the swap must only intercept the Nominatim host and pass
// every other request through to the real fetch.
const realFetch = globalThis.fetch
let fetchCalls: Array<{ url: string }> = []
function installFetch(handler: (url: string) => Promise<Response>): void {
  fetchCalls = []
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = typeof input === "string" ? input : input.toString()
    if (!u.includes("nominatim.openstreetmap.org")) {
      return realFetch(input, init)
    }
    fetchCalls.push({ url: u })
    return handler(u)
  }) as typeof fetch
}
function restoreFetch(): void {
  ;(globalThis as unknown as { fetch: typeof fetch }).fetch = realFetch
}

async function startApp(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const profile = (await import(`../routes/profile.js?t=${Date.now()}-${Math.random()}`)).default
  const app = express()
  app.use(express.json())
  app.use(profile)
  return new Promise((resolve) => {
    const server: Server = app.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      resolve({ baseUrl: `http://127.0.0.1:${port}`, close: () => new Promise((res) => { server.close(() => res()) }) })
    })
  })
}

function reset(): void {
  db.profile = null
  db.location = null
  db.written = []
  db.mkdirCalls = 0
  db.throwNext = false
}

const j = (body: unknown, method = "POST") => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })

// ── GET /v1/profile ──────────────────────────────────────────────────────────
test("GET /v1/profile - returns stored profile", async () => {
  reset()
  db.profile = makeProfile({ username: "Alex", avatar_url: "/a.png", context_verbosity: "detailed" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile`)
    assert.equal(res.status, 200)
    const body = await res.json() as ProfileRow
    assert.equal(body.username, "Alex")
    assert.equal(body.avatar_url, "/a.png")
    assert.equal(body.context_verbosity, "detailed")
  } finally { await close() }
})

test("GET /v1/profile - no row falls back to defaults", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile`)
    assert.equal(res.status, 200)
    const body = await res.json() as ProfileRow
    assert.equal(body.username, "User")
    assert.equal(body.avatar_url, null)
    assert.equal(body.context_inject_datetime, true)
    assert.equal(body.context_verbosity, "minimal")
  } finally { await close() }
})

test("GET /v1/profile - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile`)
    assert.equal(res.status, 500)
    const body = await res.json() as { error: string }
    assert.equal(body.error, "boom db")
  } finally { await close() }
})

// ── PUT /v1/profile ──────────────────────────────────────────────────────────
test("PUT /v1/profile - empty username → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile`, j({ username: "   " }, "PUT"))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, "username must be 1-64 characters")
  } finally { await close() }
})

test("PUT /v1/profile - overlong username → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/profile`, j({ username: "x".repeat(65) }, "PUT"))).status, 400)
  } finally { await close() }
})

test("PUT /v1/profile - bad context_verbosity → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile`, j({ context_verbosity: "loud" }, "PUT"))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, "context_verbosity must be 'minimal' or 'detailed'")
  } finally { await close() }
})

test("PUT /v1/profile - no editable fields → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile`, j({}, "PUT"))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, "no editable fields provided")
  } finally { await close() }
})

test("PUT /v1/profile - updates username + toggles + verbosity → 200", async () => {
  reset()
  db.profile = makeProfile({ username: "Old", context_verbosity: "minimal" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile`, j({
      username: "  New  ",
      context_inject_datetime: false,
      context_inject_location: true,
      context_verbosity: "detailed",
    }, "PUT"))
    assert.equal(res.status, 200)
    const body = await res.json() as ProfileRow
    assert.equal(body.username, "New")
    assert.equal(body.context_inject_datetime, false)
    assert.equal(body.context_verbosity, "detailed")
    assert.equal(db.profile!.username, "New")
    assert.equal(db.profile!.context_inject_datetime, false)
  } finally { await close() }
})

test("PUT /v1/profile - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/profile`, j({ username: "Alex" }, "PUT"))).status, 500)
  } finally { await close() }
})

// ── GET /v1/profile/location ─────────────────────────────────────────────────
test("GET /v1/profile/location - no row → configured false default tz", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location`)
    assert.equal(res.status, 200)
    const body = await res.json() as { configured: boolean; timezone: string }
    assert.equal(body.configured, false)
    assert.equal(body.timezone, "America/Los_Angeles")
  } finally { await close() }
})

test("GET /v1/profile/location - populated row parses lat/lon", async () => {
  reset()
  db.location = makeLocation({ city: "San Francisco", country: "United States", latitude: "37.77", longitude: "-122.42", timezone: "America/Los_Angeles" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location`)
    assert.equal(res.status, 200)
    const body = await res.json() as { configured: boolean; city: string; latitude: number; longitude: number }
    assert.equal(body.configured, true)
    assert.equal(body.city, "San Francisco")
    assert.equal(body.latitude, 37.77)
    assert.equal(body.longitude, -122.42)
  } finally { await close() }
})

test("GET /v1/profile/location - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/profile/location`)).status, 500)
  } finally { await close() }
})

// ── PUT /v1/profile/location ─────────────────────────────────────────────────
test("PUT /v1/profile/location - invalid timezone → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location`, j({ timezone: "Not/AReal_Zone_XYZ" }, "PUT"))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, "timezone must be a valid IANA name")
  } finally { await close() }
})

test("PUT /v1/profile/location - latitude out of range → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location`, j({ latitude: 91 }, "PUT"))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, "latitude must be in [-90, 90]")
  } finally { await close() }
})

test("PUT /v1/profile/location - longitude out of range → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location`, j({ longitude: -181 }, "PUT"))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, "longitude must be in [-180, 180]")
  } finally { await close() }
})

test("PUT /v1/profile/location - overlong string field → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location`, j({ city: "x".repeat(129) }, "PUT"))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, "city must be a string up to 128 chars")
  } finally { await close() }
})

test("PUT /v1/profile/location - no fields provided → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location`, j({}, "PUT"))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, "no fields provided")
  } finally { await close() }
})

test("PUT /v1/profile/location - upserts all fields → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location`, j({
      label: "Home", city: "San Francisco", region: "CA", country: "United States",
      latitude: 37.77, longitude: -122.42, timezone: "America/Los_Angeles",
    }, "PUT"))
    assert.equal(res.status, 200)
    const body = await res.json() as { configured: boolean; city: string; latitude: number; longitude: number; label: string }
    assert.equal(body.configured, true)
    assert.equal(body.city, "San Francisco")
    assert.equal(body.label, "Home")
    assert.equal(body.latitude, 37.77)
    assert.equal(body.longitude, -122.42)
    assert.equal(db.location!.city, "San Francisco")
    assert.equal(db.location!.country, "United States")
  } finally { await close() }
})

test("PUT /v1/profile/location - null fields accepted (configured false)", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location`, j({ city: null, country: null, latitude: null, longitude: null }, "PUT"))
    assert.equal(res.status, 200)
    const body = await res.json() as { configured: boolean; latitude: number | null; city: string | null }
    assert.equal(body.configured, false)
    assert.equal(body.latitude, null)
    assert.equal(body.city, null)
  } finally { await close() }
})

test("PUT /v1/profile/location - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/profile/location`, j({ city: "LA" }, "PUT"))).status, 500)
  } finally { await close() }
})

// ── POST /v1/profile/location/reverse-geocode ────────────────────────────────
test("reverse-geocode - bad latitude → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location/reverse-geocode`, j({ latitude: 200, longitude: 0 }))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, "latitude must be a number in [-90, 90]")
  } finally { await close() }
})

test("reverse-geocode - bad longitude → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location/reverse-geocode`, j({ latitude: 0, longitude: 999 }))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, "longitude must be a number in [-180, 180]")
  } finally { await close() }
})

test("reverse-geocode - success decodes address", async () => {
  reset()
  installFetch(async () => new Response(JSON.stringify({
    address: { city: "San Francisco", state: "California", country: "United States", country_code: "us" },
  }), { status: 200, headers: { "Content-Type": "application/json" } }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location/reverse-geocode`, j({ latitude: 37.77, longitude: -122.42 }))
    assert.equal(res.status, 200)
    const body = await res.json() as { city: string; region: string; country: string; country_code: string }
    assert.equal(body.city, "San Francisco")
    assert.equal(body.region, "California")
    assert.equal(body.country, "United States")
    assert.equal(body.country_code, "us")
    assert.ok(fetchCalls.some((c) => c.url.includes("nominatim.openstreetmap.org")))
  } finally { restoreFetch(); await close() }
})

test("reverse-geocode - falls back town/village + missing fields null", async () => {
  reset()
  installFetch(async () => new Response(JSON.stringify({ address: { town: "Smalltown" } }), { status: 200, headers: { "Content-Type": "application/json" } }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location/reverse-geocode`, j({ latitude: 1, longitude: 1 }))
    assert.equal(res.status, 200)
    const body = await res.json() as { city: string; region: string | null; country: string | null }
    assert.equal(body.city, "Smalltown")
    assert.equal(body.region, null)
    assert.equal(body.country, null)
  } finally { restoreFetch(); await close() }
})

test("reverse-geocode - Nominatim non-ok → 502", async () => {
  reset()
  installFetch(async () => new Response("nope", { status: 503 }))
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location/reverse-geocode`, j({ latitude: 0, longitude: 0 }))
    assert.equal(res.status, 502)
    assert.equal(((await res.json()) as { error: string }).error, "Nominatim returned 503")
  } finally { restoreFetch(); await close() }
})

test("reverse-geocode - fetch throws → 502", async () => {
  reset()
  installFetch(async () => { throw new Error("network down") })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/location/reverse-geocode`, j({ latitude: 0, longitude: 0 }))
    assert.equal(res.status, 502)
    assert.equal(((await res.json()) as { error: string }).error, "network down")
  } finally { restoreFetch(); await close() }
})

// ── POST /v1/profile/avatar/generate ─────────────────────────────────────────
test("avatar/generate - uses explicit prompt + persists versioned url → 200", async () => {
  reset()
  db.profile = makeProfile({ username: "Alex" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/avatar/generate`, j({ prompt: "a wizard", model: "gemini" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { avatar_url: string; provider: string }
    assert.match(body.avatar_url, /^\/avatars\/user-profile\.png\?v=\d+$/)
    assert.equal(body.provider, "gemini")
    assert.match(db.profile!.avatar_url ?? "", /^\/avatars\/user-profile\.png\?v=\d+$/)
    assert.equal(db.profile!.avatar_prompt, "a wizard")
  } finally { await close() }
})

test("avatar/generate - no prompt + no row uses default prompt (fast)", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/avatar/generate`, j({}))
    assert.equal(res.status, 200)
    const body = await res.json() as { avatar_url: string; provider: string }
    assert.equal(body.provider, "fast")
    assert.equal(db.profile!.avatar_prompt, 'Profile avatar for a user named "User"')
  } finally { await close() }
})

test("avatar/generate - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/profile/avatar/generate`, j({ prompt: "x" }))).status, 500)
  } finally { await close() }
})

// ── POST /v1/profile/avatar/upload ───────────────────────────────────────────
test("avatar/upload - missing image_base64 → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/avatar/upload`, j({}))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, "image_base64 is required")
  } finally { await close() }
})

test("avatar/upload - non-string image_base64 → 400", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/avatar/upload`, j({ image_base64: 12345 }))
    assert.equal(res.status, 400)
    assert.equal(((await res.json()) as { error: string }).error, "image_base64 is required")
  } finally { await close() }
})

test("avatar/upload - png success writes file + persists url → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/avatar/upload`, j({ image_base64: Buffer.from("hello").toString("base64") }))
    assert.equal(res.status, 200)
    const body = await res.json() as { avatar_url: string }
    assert.match(body.avatar_url, /^\/avatars\/user-profile\.png\?v=\d+$/)
    assert.equal(db.written.length, 1)
    assert.ok(db.written[0].path.endsWith("user-profile.png"))
    assert.match(db.profile!.avatar_url ?? "", /\.png\?v=\d+$/)
  } finally { await close() }
})

test("avatar/upload - jpeg with data URI prefix uses jpg ext → 200", async () => {
  reset()
  const { baseUrl, close } = await startApp()
  try {
    const dataUri = `data:image/jpeg;base64,${Buffer.from("jpegbytes").toString("base64")}`
    const res = await fetch(`${baseUrl}/v1/profile/avatar/upload`, j({ image_base64: dataUri, mime_type: "image/jpeg" }))
    assert.equal(res.status, 200)
    const body = await res.json() as { avatar_url: string }
    assert.match(body.avatar_url, /^\/avatars\/user-profile\.jpg\?v=\d+$/)
    assert.ok(db.written[0].path.endsWith("user-profile.jpg"))
  } finally { await close() }
})

test("avatar/upload - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/profile/avatar/upload`, j({ image_base64: "QQ==" }))).status, 500)
  } finally { await close() }
})

// ── DELETE /v1/profile/avatar ────────────────────────────────────────────────
test("DELETE /v1/profile/avatar - clears avatar → 200", async () => {
  reset()
  db.profile = makeProfile({ avatar_url: "/avatars/user-profile.png?v=1" })
  const { baseUrl, close } = await startApp()
  try {
    const res = await fetch(`${baseUrl}/v1/profile/avatar`, { method: "DELETE" })
    assert.equal(res.status, 200)
    const body = await res.json() as { cleared: boolean }
    assert.equal(body.cleared, true)
    assert.equal(db.profile!.avatar_url, null)
  } finally { await close() }
})

test("DELETE /v1/profile/avatar - db error → 500", async () => {
  reset()
  db.throwNext = true
  const { baseUrl, close } = await startApp()
  try {
    assert.equal((await fetch(`${baseUrl}/v1/profile/avatar`, { method: "DELETE" })).status, 500)
  } finally { await close() }
})
