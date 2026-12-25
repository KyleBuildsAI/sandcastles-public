/**
 * Coverage suite for the dashboard API client (src/lib/api.ts).
 *
 * apiFetch is the single export. It:
 *  - injects Content-Type + (optional) Bearer header from localStorage,
 *  - merges caller-supplied headers and spreads RequestInit options,
 *  - always sends credentials: "include",
 *  - on 401: clears the token, redirects to /login, throws "Session expired",
 *  - on other !ok: throws body.error (or "HTTP <status>" if the JSON body has
 *    no error / fails to parse),
 *  - on ok: returns the parsed JSON body.
 *
 * Vitest, jsdom environment. fetch is stubbed per-test; window.location is
 * replaced with a writable stub so the redirect branch is observable.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { apiFetch } from "../api"

/** Build a minimal Response-shaped object the way apiFetch consumes it. */
function makeRes(opts: {
  status?: number
  ok?: boolean
  json?: () => Promise<unknown>
}): Response {
  const status = opts.status ?? 200
  const ok = opts.ok ?? (status >= 200 && status < 300)
  return {
    status,
    ok,
    json: opts.json ?? (async () => ({})),
  } as unknown as Response
}

/** Read the headers passed to the most recent fetch call. */
function lastHeaders(fetchMock: ReturnType<typeof vi.fn>): Record<string, string> {
  const call = fetchMock.mock.calls.at(-1)
  const init = call?.[1] as RequestInit | undefined
  return (init?.headers ?? {}) as Record<string, string>
}

describe("apiFetch", () => {
  let fetchMock: ReturnType<typeof vi.fn>
  let locationStub: { href: string }

  beforeEach(() => {
    localStorage.clear()

    fetchMock = vi.fn()
    vi.stubGlobal("fetch", fetchMock)

    // jsdom's window.location is not assignable; replace it with a writable
    // object so the 401 redirect (window.location.href = ...) is observable.
    locationStub = { href: "http://localhost/" }
    Object.defineProperty(window, "location", {
      configurable: true,
      writable: true,
      value: locationStub as unknown as Location,
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  // ── success path ──────────────────────────────────────────────────────────
  it("returns the parsed JSON body on a 2xx response", async () => {
    const payload = { hello: "world", n: 42 }
    fetchMock.mockResolvedValue(makeRes({ status: 200, json: async () => payload }))

    const result = await apiFetch<typeof payload>("/api/thing")

    expect(result).toEqual(payload)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith("/api/thing", expect.any(Object))
  })

  it("always sends credentials: 'include' and a default Content-Type", async () => {
    fetchMock.mockResolvedValue(makeRes({ json: async () => ({}) }))

    await apiFetch("/api/x")

    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(init.credentials).toBe("include")
    expect(lastHeaders(fetchMock)["Content-Type"]).toBe("application/json")
  })

  // ── token / header behavior ─────────────────────────────────────────────────
  it("omits the Authorization header when no token is stored", async () => {
    fetchMock.mockResolvedValue(makeRes({ json: async () => ({}) }))

    await apiFetch("/api/x")

    expect(lastHeaders(fetchMock)).not.toHaveProperty("Authorization")
  })

  it("attaches a Bearer Authorization header when a token is stored", async () => {
    localStorage.setItem("sandcastles_token", "tok-123")
    fetchMock.mockResolvedValue(makeRes({ json: async () => ({}) }))

    await apiFetch("/api/x")

    expect(lastHeaders(fetchMock)["Authorization"]).toBe("Bearer tok-123")
  })

  it("merges caller-supplied headers and spreads other RequestInit options", async () => {
    fetchMock.mockResolvedValue(makeRes({ json: async () => ({}) }))

    await apiFetch("/api/x", {
      method: "POST",
      body: JSON.stringify({ a: 1 }),
      headers: { "X-Custom": "yes", "Content-Type": "text/plain" },
    })

    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(init.method).toBe("POST")
    expect(init.body).toBe(JSON.stringify({ a: 1 }))
    const headers = lastHeaders(fetchMock)
    expect(headers["X-Custom"]).toBe("yes")
    // Caller-supplied Content-Type overrides the default (spread comes after).
    expect(headers["Content-Type"]).toBe("text/plain")
  })

  it("tolerates options with no headers property", async () => {
    fetchMock.mockResolvedValue(makeRes({ json: async () => ({}) }))

    await apiFetch("/api/x", { method: "DELETE" })

    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(init.method).toBe("DELETE")
    expect(lastHeaders(fetchMock)["Content-Type"]).toBe("application/json")
  })

  // ── 401 redirect branch ────────────────────────────────────────────────────
  it("on 401 clears the token, redirects to /login, and throws 'Session expired'", async () => {
    localStorage.setItem("sandcastles_token", "tok-123")
    fetchMock.mockResolvedValue(makeRes({ status: 401, ok: false }))

    await expect(apiFetch("/api/secure")).rejects.toThrow("Session expired")

    expect(localStorage.getItem("sandcastles_token")).toBeNull()
    expect(locationStub.href).toBe("/login")
  })

  // ── non-401 error branches ─────────────────────────────────────────────────
  it("throws the server-provided error message on a non-401 !ok response", async () => {
    fetchMock.mockResolvedValue(
      makeRes({ status: 400, ok: false, json: async () => ({ error: "bad input" }) }),
    )

    await expect(apiFetch("/api/x")).rejects.toThrow("bad input")
    expect(locationStub.href).toBe("http://localhost/") // no redirect on non-401
  })

  it("falls back to 'HTTP <status>' when the error body has no error field", async () => {
    fetchMock.mockResolvedValue(
      makeRes({ status: 500, ok: false, json: async () => ({ detail: "oops" }) }),
    )

    await expect(apiFetch("/api/x")).rejects.toThrow("HTTP 500")
  })

  it("falls back to 'HTTP <status>' when parsing the error body throws", async () => {
    fetchMock.mockResolvedValue(
      makeRes({
        status: 503,
        ok: false,
        json: async () => {
          throw new Error("not json")
        },
      }),
    )

    await expect(apiFetch("/api/x")).rejects.toThrow("HTTP 503")
  })

  // ── fetch rejection propagation ─────────────────────────────────────────────
  it("propagates a network-level fetch rejection", async () => {
    fetchMock.mockRejectedValue(new Error("network down"))

    await expect(apiFetch("/api/x")).rejects.toThrow("network down")
  })
})
