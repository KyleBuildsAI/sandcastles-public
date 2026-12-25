/**
 * Coverage for the useWebSocket hook.
 *
 * The hook reads `sandcastles_token` from localStorage, opens a WebSocket to
 * `${protocol}//${host}/ws`, sends an auth message on open, reports a
 * `connected` flag, fans incoming messages out to an onEvent callback (skipping
 * the `auth_ok` handshake ack and swallowing JSON parse errors), and reconnects
 * with capped exponential backoff on close. On unmount it marks the socket
 * closed (so no reconnect fires) and calls ws.close().
 *
 * We install a fake WebSocket constructor so we can capture each instance and
 * drive its lifecycle handlers (onopen/onmessage/onclose/onerror) by hand from
 * inside act(). localStorage and window.location are stubbed per-test.
 *
 * Vitest, jsdom environment (per vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import { useWebSocket } from "../useWebSocket"
import type { WsEvent } from "../../lib/ws"

// ── Fake WebSocket ───────────────────────────────────────────────────────────
//
// Records every constructed socket so a test can grab the latest instance,
// inspect the URL it was opened with, drive its handlers, and assert close().

interface FakeSocket {
  url: string
  send: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
  onopen: ((this: WebSocket, ev: Event) => void) | null
  onclose: ((this: WebSocket, ev: CloseEvent) => void) | null
  onmessage: ((this: WebSocket, ev: MessageEvent) => void) | null
  onerror: ((this: WebSocket, ev: Event) => void) | null
}

let sockets: FakeSocket[] = []

function installFakeWebSocket(): void {
  const ctor = vi.fn(function (this: FakeSocket, url: string) {
    this.url = url
    this.send = vi.fn()
    this.close = vi.fn()
    this.onopen = null
    this.onclose = null
    this.onmessage = null
    this.onerror = null
    sockets.push(this)
  }) as unknown as typeof WebSocket
  vi.stubGlobal("WebSocket", ctor)
}

function latestSocket(): FakeSocket {
  if (sockets.length === 0) throw new Error("no WebSocket was constructed")
  return sockets[sockets.length - 1]
}

// ── localStorage stub ────────────────────────────────────────────────────────

function installLocalStorage(initial: Record<string, string> = {}): Map<string, string> {
  const store = new Map<string, string>(Object.entries(initial))
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
    clear: () => void store.clear(),
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    get length() { return store.size },
  } as unknown as Storage)
  return store
}

// ── location stub ────────────────────────────────────────────────────────────

function setLocation(protocol: string, host: string): void {
  vi.stubGlobal("location", { protocol, host } as unknown as Location)
}

beforeEach(() => {
  sockets = []
  installFakeWebSocket()
  installLocalStorage({ sandcastles_token: "tok-123" })
  setLocation("http:", "example.test")
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// ── No token (PIN disabled): connects, skips the auth frame ─────────────────

describe("useWebSocket - no token", () => {
  it("connects without a token and skips the auth frame", () => {
    // With the login PIN disabled there is no token in storage; the
    // server auths /ws connections on arrival, so the hook must still
    // connect - it just has no auth frame to send.
    installLocalStorage({}) // no sandcastles_token
    const onEvent = vi.fn()
    const { result } = renderHook(() => useWebSocket(onEvent))

    expect(sockets).toHaveLength(1)
    const ws = latestSocket()
    act(() => {
      ws.onopen?.call(ws as unknown as WebSocket, new Event("open"))
    })

    expect(result.current.connected).toBe(true)
    expect(ws.send).not.toHaveBeenCalled()
  })
})

// ── Connection lifecycle ─────────────────────────────────────────────────────

describe("useWebSocket - connection", () => {
  it("opens a ws:// socket to host/ws when the page is http", () => {
    const onEvent = vi.fn()
    renderHook(() => useWebSocket(onEvent))

    expect(sockets).toHaveLength(1)
    expect(latestSocket().url).toBe("ws://example.test/ws")
  })

  it("opens a wss:// socket when the page is served over https", () => {
    setLocation("https:", "secure.test")
    const onEvent = vi.fn()
    renderHook(() => useWebSocket(onEvent))

    expect(latestSocket().url).toBe("wss://secure.test/ws")
  })

  it("starts disconnected and flips connected=true after onopen, sending the auth message", () => {
    const onEvent = vi.fn()
    const { result } = renderHook(() => useWebSocket(onEvent))

    expect(result.current.connected).toBe(false)

    const ws = latestSocket()
    act(() => {
      ws.onopen?.call(ws as unknown as WebSocket, new Event("open"))
    })

    expect(result.current.connected).toBe(true)
    expect(ws.send).toHaveBeenCalledTimes(1)
    expect(ws.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth", token: "tok-123" }))
  })
})

// ── Inbound messages ─────────────────────────────────────────────────────────

describe("useWebSocket - onmessage", () => {
  it("forwards a parsed business event to onEvent", () => {
    const onEvent = vi.fn()
    renderHook(() => useWebSocket(onEvent))
    const ws = latestSocket()

    const event: WsEvent = {
      type: "run_update",
      task_id: "t1",
      data: { progress: 42 },
      timestamp: "2026-05-29T00:00:00.000Z",
    }
    act(() => {
      ws.onmessage?.call(
        ws as unknown as WebSocket,
        new MessageEvent("message", { data: JSON.stringify(event) }),
      )
    })

    expect(onEvent).toHaveBeenCalledTimes(1)
    expect(onEvent).toHaveBeenCalledWith(event)
  })

  it("ignores the auth_ok handshake ack and does not call onEvent", () => {
    const onEvent = vi.fn()
    renderHook(() => useWebSocket(onEvent))
    const ws = latestSocket()

    act(() => {
      ws.onmessage?.call(
        ws as unknown as WebSocket,
        new MessageEvent("message", { data: JSON.stringify({ type: "auth_ok" }) }),
      )
    })

    expect(onEvent).not.toHaveBeenCalled()
  })

  it("swallows JSON parse errors without throwing or calling onEvent", () => {
    const onEvent = vi.fn()
    renderHook(() => useWebSocket(onEvent))
    const ws = latestSocket()

    act(() => {
      ws.onmessage?.call(
        ws as unknown as WebSocket,
        new MessageEvent("message", { data: "{not valid json" }),
      )
    })

    expect(onEvent).not.toHaveBeenCalled()
  })

  it("always calls the latest onEvent via the ref, even after the callback prop changes", () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender } = renderHook(({ cb }) => useWebSocket(cb), {
      initialProps: { cb: first as (e: WsEvent) => void },
    })
    const ws = latestSocket()

    rerender({ cb: second as (e: WsEvent) => void })

    const event: WsEvent = { type: "x", task_id: "t", data: {}, timestamp: "2026-05-29T00:00:00.000Z" }
    act(() => {
      ws.onmessage?.call(
        ws as unknown as WebSocket,
        new MessageEvent("message", { data: JSON.stringify(event) }),
      )
    })

    // Changing the prop must NOT tear down the socket (token is stable).
    expect(sockets).toHaveLength(1)
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledWith(event)
  })

  it("invokes onerror without effect (it is a no-op delegating to onclose)", () => {
    const onEvent = vi.fn()
    const { result } = renderHook(() => useWebSocket(onEvent))
    const ws = latestSocket()

    expect(() =>
      act(() => {
        ws.onerror?.call(ws as unknown as WebSocket, new Event("error"))
      }),
    ).not.toThrow()
    expect(result.current.connected).toBe(false)
  })
})

// ── Reconnect / backoff on close ─────────────────────────────────────────────

describe("useWebSocket - onclose reconnect", () => {
  it("sets connected=false on close and reconnects after the backoff delay", () => {
    vi.useFakeTimers()
    const onEvent = vi.fn()
    const { result } = renderHook(() => useWebSocket(onEvent))

    const ws = latestSocket()
    act(() => {
      ws.onopen?.call(ws as unknown as WebSocket, new Event("open"))
    })
    expect(result.current.connected).toBe(true)

    act(() => {
      ws.onclose?.call(ws as unknown as WebSocket, new CloseEvent("close"))
    })
    expect(result.current.connected).toBe(false)
    // Reconnect timer hasn't fired yet -> still one socket.
    expect(sockets).toHaveLength(1)

    act(() => {
      vi.advanceTimersByTime(1000)
    })
    // A fresh socket was opened by the scheduled reconnect.
    expect(sockets).toHaveLength(2)
  })

  it("doubles the backoff delay on consecutive closes (1s then 2s)", () => {
    vi.useFakeTimers()
    const onEvent = vi.fn()
    renderHook(() => useWebSocket(onEvent))

    // First close → schedules reconnect at 1000ms, bumps delay to 2000.
    act(() => {
      latestSocket().onclose?.call(latestSocket() as unknown as WebSocket, new CloseEvent("close"))
    })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(sockets).toHaveLength(2)

    // Second close on the reconnected socket → scheduled at 2000ms.
    act(() => {
      latestSocket().onclose?.call(latestSocket() as unknown as WebSocket, new CloseEvent("close"))
    })
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    // Not yet - backoff is now 2000ms.
    expect(sockets).toHaveLength(2)
    act(() => {
      vi.advanceTimersByTime(1000)
    })
    expect(sockets).toHaveLength(3)
  })

  it("resets the backoff delay to 1s after a successful reopen", () => {
    vi.useFakeTimers()
    const onEvent = vi.fn()
    renderHook(() => useWebSocket(onEvent))

    // close → reconnect at 1s (delay now 2s)
    act(() => {
      latestSocket().onclose?.call(latestSocket() as unknown as WebSocket, new CloseEvent("close"))
    })
    act(() => { vi.advanceTimersByTime(1000) })
    expect(sockets).toHaveLength(2)

    // reopen resets delay back to 1s
    act(() => {
      latestSocket().onopen?.call(latestSocket() as unknown as WebSocket, new Event("open"))
    })
    // close again → should reconnect after just 1s, not 2s
    act(() => {
      latestSocket().onclose?.call(latestSocket() as unknown as WebSocket, new CloseEvent("close"))
    })
    act(() => { vi.advanceTimersByTime(1000) })
    expect(sockets).toHaveLength(3)
  })
})

// ── Cleanup on unmount ───────────────────────────────────────────────────────

describe("useWebSocket - cleanup", () => {
  it("closes the socket on unmount", () => {
    const onEvent = vi.fn()
    const { unmount } = renderHook(() => useWebSocket(onEvent))
    const ws = latestSocket()

    unmount()
    expect(ws.close).toHaveBeenCalledTimes(1)
  })

  it("does not reconnect after unmount even when a close fires post-teardown", () => {
    vi.useFakeTimers()
    const onEvent = vi.fn()
    const { unmount } = renderHook(() => useWebSocket(onEvent))
    const ws = latestSocket()

    unmount()
    // Simulate a late close event arriving after teardown.
    act(() => {
      ws.onclose?.call(ws as unknown as WebSocket, new CloseEvent("close"))
    })
    act(() => {
      vi.advanceTimersByTime(60000)
    })
    // `closed` flag short-circuits the reconnect → still just the one socket.
    expect(sockets).toHaveLength(1)
  })
})

// ── Token changes re-establish the connection ────────────────────────────────

describe("useWebSocket - token changes", () => {
  it("tears down and reopens when the stored token changes between renders", () => {
    const store = installLocalStorage({ sandcastles_token: "tok-A" })
    const onEvent = vi.fn()
    const { rerender } = renderHook(() => useWebSocket(onEvent))

    expect(sockets).toHaveLength(1)
    const firstSocket = latestSocket()

    // Change the token and re-render so the effect dependency changes.
    store.set("sandcastles_token", "tok-B")
    rerender()

    expect(firstSocket.close).toHaveBeenCalledTimes(1)
    expect(sockets).toHaveLength(2)

    // The new socket authenticates with the new token on open.
    const newSocket = latestSocket()
    act(() => {
      newSocket.onopen?.call(newSocket as unknown as WebSocket, new Event("open"))
    })
    expect(newSocket.send).toHaveBeenCalledWith(JSON.stringify({ type: "auth", token: "tok-B" }))
  })

  it("closes the existing socket and reconnects tokenless when the token is removed", () => {
    const store = installLocalStorage({ sandcastles_token: "tok-A" })
    const onEvent = vi.fn()
    const { result, rerender } = renderHook(() => useWebSocket(onEvent))

    const firstSocket = latestSocket()
    expect(sockets).toHaveLength(1)

    store.delete("sandcastles_token")
    rerender()

    expect(firstSocket.close).toHaveBeenCalledTimes(1)
    // A new tokenless socket replaces the old one (the server auths
    // connections on arrival when the login PIN is disabled).
    expect(sockets).toHaveLength(2)
    const secondSocket = latestSocket()
    expect(result.current.connected).toBe(false)

    act(() => {
      secondSocket.onopen?.call(secondSocket as unknown as WebSocket, new Event("open"))
    })
    expect(result.current.connected).toBe(true)
    expect(secondSocket.send).not.toHaveBeenCalled()
  })
})
