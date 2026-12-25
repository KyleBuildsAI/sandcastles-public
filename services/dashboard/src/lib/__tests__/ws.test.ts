/**
 * Coverage suite for src/lib/ws.ts - connectWebSocket.
 *
 * The module reads the bearer token from localStorage (C4/C5), opens a
 * WebSocket to the same host with a protocol derived from window.location,
 * sends an auth frame on open, and routes inbound messages to onEvent while
 * swallowing the auth_ok handshake ack and any JSON parse errors.
 *
 * We replace the global WebSocket with a controllable fake so we can drive the
 * onopen/onmessage/onerror handlers the production code installs, and inspect
 * the constructed URL plus the frame it sends after connecting.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { connectWebSocket, type WsEvent } from "../ws"

// ── Controllable WebSocket fake ──────────────────────────────────────────────
// Records the constructor URL and exposes send as a spy. The handlers the
// module assigns (onopen/onmessage/onerror) are invoked manually by each test
// to simulate the server side of the socket.
interface FakeWs {
  url: string
  send: ReturnType<typeof vi.fn>
  onopen: (() => void) | null
  onmessage: ((ev: { data: string }) => void) | null
  onerror: (() => void) | null
}

let lastSocket: FakeWs | null = null
let constructorCalls = 0

class FakeWebSocket {
  url: string
  send = vi.fn()
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onerror: (() => void) | null = null

  constructor(url: string) {
    this.url = url
    constructorCalls++
    lastSocket = this as unknown as FakeWs
  }
}

// Mutable holder for window.location so individual tests can pick the protocol
// (https → wss, otherwise ws) and host that the module reads.
function setLocation(protocol: string, host: string): void {
  Object.defineProperty(window, "location", {
    configurable: true,
    writable: true,
    value: { protocol, host } as unknown as Location,
  })
}

beforeEach(() => {
  lastSocket = null
  constructorCalls = 0
  localStorage.clear()
  vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket)
  setLocation("http:", "localhost:5173")
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe("connectWebSocket - tokenless (PIN disabled)", () => {
  it("connects without a token and skips the auth frame", () => {
    // With the login PIN disabled there is no token in storage; the
    // server auths /ws connections on arrival, so the client must
    // still connect - it just has no auth frame to send.
    const onEvent = vi.fn()
    const result = connectWebSocket(onEvent)

    expect(result).not.toBeNull()
    expect(constructorCalls).toBe(1)
    lastSocket?.onopen?.()
    expect(lastSocket?.send).not.toHaveBeenCalled()
  })

  it("treats an empty-string token as tokenless and skips the auth frame", () => {
    localStorage.setItem("sandcastles_token", "")
    const result = connectWebSocket(vi.fn())

    expect(result).not.toBeNull()
    expect(constructorCalls).toBe(1)
    lastSocket?.onopen?.()
    expect(lastSocket?.send).not.toHaveBeenCalled()
  })
})

describe("connectWebSocket - URL/protocol selection", () => {
  it("uses ws:// for a plain http page and targets <host>/ws", () => {
    localStorage.setItem("sandcastles_token", "tok-1")
    setLocation("http:", "localhost:5173")

    const ws = connectWebSocket(vi.fn())

    expect(ws).not.toBeNull()
    expect(constructorCalls).toBe(1)
    expect(lastSocket?.url).toBe("ws://localhost:5173/ws")
  })

  it("uses wss:// when the page is served over https", () => {
    localStorage.setItem("sandcastles_token", "tok-2")
    setLocation("https:", "sandcastles.example.com")

    connectWebSocket(vi.fn())

    expect(lastSocket?.url).toBe("wss://sandcastles.example.com/ws")
  })

  it("falls back to ws:// for non-https protocols other than http (e.g. file:)", () => {
    localStorage.setItem("sandcastles_token", "tok-3")
    setLocation("file:", "somehost")

    connectWebSocket(vi.fn())

    expect(lastSocket?.url).toBe("ws://somehost/ws")
  })

  it("returns the live socket instance to the caller", () => {
    localStorage.setItem("sandcastles_token", "tok-4")

    const ws = connectWebSocket(vi.fn())

    // The returned object is the very socket we constructed.
    expect(ws as unknown as FakeWs).toBe(lastSocket)
  })
})

describe("connectWebSocket - onopen auth handshake (C4)", () => {
  it("sends the auth frame carrying the stored token once the socket opens", () => {
    localStorage.setItem("sandcastles_token", "secret-token")
    connectWebSocket(vi.fn())

    // Nothing is sent before the socket signals open.
    expect(lastSocket?.send).not.toHaveBeenCalled()

    lastSocket?.onopen?.()

    expect(lastSocket?.send).toHaveBeenCalledTimes(1)
    expect(lastSocket?.send).toHaveBeenCalledWith(
      JSON.stringify({ type: "auth", token: "secret-token" }),
    )
  })
})

describe("connectWebSocket - onmessage routing", () => {
  it("forwards a parsed business event to onEvent", () => {
    localStorage.setItem("sandcastles_token", "tok")
    const onEvent = vi.fn<(event: WsEvent) => void>()
    connectWebSocket(onEvent)

    const event: WsEvent = {
      type: "task_update",
      task_id: "t-1",
      data: { status: "running" },
      timestamp: "2026-05-29T00:00:00Z",
    }
    lastSocket?.onmessage?.({ data: JSON.stringify(event) })

    expect(onEvent).toHaveBeenCalledTimes(1)
    expect(onEvent).toHaveBeenCalledWith(event)
  })

  it("swallows the auth_ok handshake ack without invoking onEvent", () => {
    localStorage.setItem("sandcastles_token", "tok")
    const onEvent = vi.fn()
    connectWebSocket(onEvent)

    lastSocket?.onmessage?.({ data: JSON.stringify({ type: "auth_ok" }) })

    expect(onEvent).not.toHaveBeenCalled()
  })

  it("ignores malformed JSON instead of throwing", () => {
    localStorage.setItem("sandcastles_token", "tok")
    const onEvent = vi.fn()
    connectWebSocket(onEvent)

    expect(() => lastSocket?.onmessage?.({ data: "{not json" })).not.toThrow()
    expect(onEvent).not.toHaveBeenCalled()
  })

  it("routes a second non-auth_ok message after the ack is swallowed", () => {
    localStorage.setItem("sandcastles_token", "tok")
    const onEvent = vi.fn()
    connectWebSocket(onEvent)

    lastSocket?.onmessage?.({ data: JSON.stringify({ type: "auth_ok" }) })
    const real = { type: "log", task_id: "t-2", data: {}, timestamp: "now" }
    lastSocket?.onmessage?.({ data: JSON.stringify(real) })

    expect(onEvent).toHaveBeenCalledTimes(1)
    expect(onEvent).toHaveBeenCalledWith(real)
  })
})

describe("connectWebSocket - onerror handler", () => {
  it("installs a silent error handler that does not throw", () => {
    localStorage.setItem("sandcastles_token", "tok")
    const onEvent = vi.fn()
    connectWebSocket(onEvent)

    expect(typeof lastSocket?.onerror).toBe("function")
    expect(() => lastSocket?.onerror?.()).not.toThrow()
    expect(onEvent).not.toHaveBeenCalled()
  })
})
