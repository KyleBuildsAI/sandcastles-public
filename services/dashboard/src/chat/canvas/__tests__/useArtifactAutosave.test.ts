/**
 * Coverage for useArtifactAutosave - the debounced autosave HOOK that owns the
 * "idle / dirty / saving / saved / error" state machine, a debounce timer, and
 * the PATCH /v1/artifacts/:id request.
 *
 * This is a pure logic HOOK (no JSX, no router, no react-query, no browser
 * file/canvas surface): editors call `markDirty(payload)` to schedule a save,
 * and `saveNow()` to force one. Its only seam is `apiFetch` from
 * `../../lib/api`, which we mock. The hook lives at src/chat/canvas/, so from
 * src/chat/canvas/__tests__/ the module is "../useArtifactAutosave" and lib
 * gains one extra "../" → "../../../lib/api".
 *
 * Timer-driven branches are exercised with fake timers; the debounce schedules
 * a setTimeout whose callback chains through an `inflight` promise, so after
 * advancing timers we await microtasks (await Promise.resolve / waitFor) before
 * asserting the resolved status.
 *
 * Branches covered:
 *   - markDirty with null artifactId → no-op (no status change, no timer),
 *   - markDirty → "dirty", debounce fires PATCH → "saving" → "saved",
 *   - merge of successive markDirty payloads into one PATCH body,
 *   - debounce coalescing (clearTimeout of the prior timer → single PATCH),
 *   - lastSavedAt populated on success,
 *   - flush error path: Error instance → errorMsg = err.message, status "error",
 *   - flush error path: non-Error throw → errorMsg = String(err),
 *   - re-dirty during an in-flight save → post-save status "dirty",
 *   - saveNow with no pending → immediate "saved", skips PATCH + cancels timer,
 *   - saveNow with pending → flush immediately (no debounce wait),
 *   - inflight chaining: two debounced flushes serialize through one chain,
 *   - custom delayMs honoured (and default 900 used when omitted),
 *   - unmount clears the pending debounce timer (cleanup effect).
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../../lib/api"
import { useArtifactAutosave } from "../useArtifactAutosave"

const mockApiFetch = apiFetch as unknown as ReturnType<typeof vi.fn>

/**
 * Flush queued microtasks so chained `.then(flush)` promises settle.
 *
 * The debounce callback builds a promise chain (`inflight.then(flush)` plus a
 * `.finally`), so several microtask turns are needed before all `setState`
 * calls have fired. We avoid Testing Library's `waitFor` here because it polls
 * on real timers, which are faked in this suite and would never tick.
 */
async function flushMicrotasks() {
  await act(async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve()
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  mockApiFetch.mockReset()
  mockApiFetch.mockResolvedValue({ ok: true })
})

afterEach(() => {
  vi.runOnlyPendingTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ── Initial state ──────────────────────────────────────────────────────────────

describe("useArtifactAutosave - initial state", () => {
  it("starts idle with no error and no saved timestamp", () => {
    const { result } = renderHook(() => useArtifactAutosave("art-1"))
    expect(result.current.status).toBe("idle")
    expect(result.current.errorMsg).toBeNull()
    expect(result.current.lastSavedAt).toBeNull()
    expect(typeof result.current.markDirty).toBe("function")
    expect(typeof result.current.saveNow).toBe("function")
  })
})

// ── Null artifactId gate ────────────────────────────────────────────────────────

describe("useArtifactAutosave - null artifactId", () => {
  it("markDirty is a no-op when artifactId is null (no status change, no PATCH)", () => {
    const { result } = renderHook(() => useArtifactAutosave(null))
    act(() => {
      result.current.markDirty({ title: "x" })
    })
    expect(result.current.status).toBe("idle")
    // Even after the debounce window, nothing was scheduled.
    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(mockApiFetch).not.toHaveBeenCalled()
  })

  it("flush (via saveNow→flush) does nothing when artifactId is null", async () => {
    const { result } = renderHook(() => useArtifactAutosave(null))
    // markDirty no-op leaves pending null, so saveNow short-circuits to "saved".
    act(() => {
      result.current.markDirty({ content: "y" })
    })
    await act(async () => {
      await result.current.saveNow()
    })
    expect(mockApiFetch).not.toHaveBeenCalled()
    expect(result.current.status).toBe("saved")
  })
})

// ── Debounced happy path ────────────────────────────────────────────────────────

describe("useArtifactAutosave - debounced save", () => {
  it("markDirty → dirty, then debounce fires a single PATCH and lands on saved", async () => {
    const { result } = renderHook(() => useArtifactAutosave("art-7", { delayMs: 500 }))

    act(() => {
      result.current.markDirty({ title: "Hello" })
    })
    expect(result.current.status).toBe("dirty")
    expect(mockApiFetch).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    await flushMicrotasks()

    expect(mockApiFetch).toHaveBeenCalledTimes(1)
    const [path, init] = mockApiFetch.mock.calls[0]
    expect(path).toBe("/v1/artifacts/art-7")
    expect(init).toMatchObject({ method: "PATCH" })
    expect(JSON.parse(init.body)).toEqual({ title: "Hello" })

    expect(result.current.status).toBe("saved")
    expect(result.current.errorMsg).toBeNull()
    expect(result.current.lastSavedAt).toBeInstanceOf(Date)
  })

  it("coalesces rapid edits: clearTimeout collapses many markDirty into one merged PATCH", async () => {
    const { result } = renderHook(() => useArtifactAutosave("art-merge", { delayMs: 400 }))

    act(() => {
      result.current.markDirty({ title: "A" })
    })
    act(() => {
      vi.advanceTimersByTime(100)
    })
    act(() => {
      result.current.markDirty({ content: "body" })
    })
    act(() => {
      vi.advanceTimersByTime(100)
    })
    act(() => {
      result.current.markDirty({ title: "B", structured_data: { rows: 2 } })
    })

    // Only the last debounce window matters; earlier timers were cleared.
    await act(async () => {
      vi.advanceTimersByTime(400)
    })
    await flushMicrotasks()

    expect(mockApiFetch).toHaveBeenCalledTimes(1)
    const body = JSON.parse(mockApiFetch.mock.calls[0][1].body)
    // Later title overrides earlier; content + structured_data merged in.
    expect(body).toEqual({ title: "B", content: "body", structured_data: { rows: 2 } })
  })

  it("uses the default 900ms debounce when no delayMs is provided", async () => {
    const { result } = renderHook(() => useArtifactAutosave("art-default"))
    act(() => {
      result.current.markDirty({ content: "z" })
    })

    act(() => {
      vi.advanceTimersByTime(899)
    })
    expect(mockApiFetch).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    await flushMicrotasks()
    expect(mockApiFetch).toHaveBeenCalledTimes(1)
  })
})

// ── Re-dirty while in flight ─────────────────────────────────────────────────────

describe("useArtifactAutosave - re-dirty during save", () => {
  it("flush ends on 'dirty' when a new edit lands before the PATCH resolves", async () => {
    let release!: () => void
    mockApiFetch.mockImplementationOnce(
      () =>
        new Promise<unknown>((resolve) => {
          release = () => resolve({ ok: true })
        }),
    )

    const { result } = renderHook(() => useArtifactAutosave("art-race", { delayMs: 300 }))

    act(() => {
      result.current.markDirty({ title: "first" })
    })
    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    await flushMicrotasks()

    // PATCH is in flight; flush ran setStatus("saving") synchronously.
    expect(result.current.status).toBe("saving")

    // New edit arrives while the request is still pending → pending.current set,
    // and status flips back to "dirty" via markDirty.
    act(() => {
      result.current.markDirty({ content: "second" })
    })
    expect(result.current.status).toBe("dirty")

    // Now let the original PATCH resolve.
    await act(async () => {
      release()
      await Promise.resolve()
    })
    await flushMicrotasks()

    // Because pending.current is non-null at resolution, flush sets "dirty".
    expect(result.current.status).toBe("dirty")
    expect(result.current.lastSavedAt).toBeInstanceOf(Date)
  })
})

// ── Error paths ──────────────────────────────────────────────────────────────────

describe("useArtifactAutosave - error handling", () => {
  it("surfaces an Error message and lands on 'error' when the PATCH rejects", async () => {
    mockApiFetch.mockRejectedValueOnce(new Error("network down"))
    const { result } = renderHook(() => useArtifactAutosave("art-err", { delayMs: 200 }))

    act(() => {
      result.current.markDirty({ title: "oops" })
    })
    await act(async () => {
      vi.advanceTimersByTime(200)
    })
    await flushMicrotasks()

    expect(result.current.status).toBe("error")
    expect(result.current.errorMsg).toBe("network down")
  })

  it("stringifies a non-Error rejection into errorMsg", async () => {
    mockApiFetch.mockRejectedValueOnce("boom-string")
    const { result } = renderHook(() => useArtifactAutosave("art-err2", { delayMs: 200 }))

    act(() => {
      result.current.markDirty({ content: "c" })
    })
    await act(async () => {
      vi.advanceTimersByTime(200)
    })
    await flushMicrotasks()

    expect(result.current.status).toBe("error")
    expect(result.current.errorMsg).toBe("boom-string")
  })

  it("clears a prior error message when a subsequent save starts", async () => {
    mockApiFetch.mockRejectedValueOnce(new Error("first fail"))
    const { result } = renderHook(() => useArtifactAutosave("art-recover", { delayMs: 100 }))

    act(() => {
      result.current.markDirty({ title: "1" })
    })
    await act(async () => {
      vi.advanceTimersByTime(100)
    })
    await flushMicrotasks()
    expect(result.current.errorMsg).toBe("first fail")

    // Next save succeeds → errorMsg reset to null on flush start.
    mockApiFetch.mockResolvedValueOnce({ ok: true })
    act(() => {
      result.current.markDirty({ title: "2" })
    })
    await act(async () => {
      vi.advanceTimersByTime(100)
    })
    await flushMicrotasks()

    expect(result.current.status).toBe("saved")
    expect(result.current.errorMsg).toBeNull()
  })
})

// ── saveNow (force-save) ─────────────────────────────────────────────────────────

describe("useArtifactAutosave - saveNow", () => {
  it("with no pending edits, saveNow flips to 'saved' without a PATCH", async () => {
    const { result } = renderHook(() => useArtifactAutosave("art-now"))
    await act(async () => {
      await result.current.saveNow()
    })
    expect(mockApiFetch).not.toHaveBeenCalled()
    expect(result.current.status).toBe("saved")
  })

  it("with a pending edit, saveNow flushes immediately (cancelling the debounce)", async () => {
    const { result } = renderHook(() => useArtifactAutosave("art-now2", { delayMs: 5000 }))

    act(() => {
      result.current.markDirty({ title: "force" })
    })
    expect(result.current.status).toBe("dirty")

    await act(async () => {
      await result.current.saveNow()
    })
    await flushMicrotasks()

    // PATCH happened without waiting out the 5s debounce.
    expect(mockApiFetch).toHaveBeenCalledTimes(1)
    expect(JSON.parse(mockApiFetch.mock.calls[0][1].body)).toEqual({ title: "force" })
    expect(result.current.status).toBe("saved")

    // The original debounce timer was cleared: advancing time fires no 2nd PATCH.
    act(() => {
      vi.advanceTimersByTime(5000)
    })
    expect(mockApiFetch).toHaveBeenCalledTimes(1)
  })

  it("propagates a flush error through saveNow", async () => {
    mockApiFetch.mockRejectedValueOnce(new Error("save-now fail"))
    const { result } = renderHook(() => useArtifactAutosave("art-now3", { delayMs: 9000 }))

    act(() => {
      result.current.markDirty({ content: "data" })
    })
    await act(async () => {
      await result.current.saveNow()
    })

    expect(result.current.status).toBe("error")
    expect(result.current.errorMsg).toBe("save-now fail")
  })
})

// ── Inflight chaining ────────────────────────────────────────────────────────────

describe("useArtifactAutosave - inflight serialization", () => {
  it("serializes two debounced flushes through the inflight chain", async () => {
    const order: string[] = []
    mockApiFetch.mockImplementation(async (path: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string)
      order.push(body.title)
      return { ok: true }
    })

    const { result } = renderHook(() => useArtifactAutosave("art-chain", { delayMs: 100 }))

    // First debounce window completes a flush.
    act(() => {
      result.current.markDirty({ title: "one" })
    })
    await act(async () => {
      vi.advanceTimersByTime(100)
    })
    await flushMicrotasks()
    expect(result.current.status).toBe("saved")

    // Second, separate edit + debounce → second flush, chained after the first.
    act(() => {
      result.current.markDirty({ title: "two" })
    })
    await act(async () => {
      vi.advanceTimersByTime(100)
    })
    await flushMicrotasks()
    expect(result.current.status).toBe("saved")

    expect(order).toEqual(["one", "two"])
    expect(mockApiFetch).toHaveBeenCalledTimes(2)
  })
})

// ── Unmount cleanup ──────────────────────────────────────────────────────────────

describe("useArtifactAutosave - unmount cleanup", () => {
  it("clears the pending debounce timer on unmount so no PATCH fires after teardown", async () => {
    const { result, unmount } = renderHook(() =>
      useArtifactAutosave("art-unmount", { delayMs: 800 }),
    )

    act(() => {
      result.current.markDirty({ title: "scheduled" })
    })
    // Tear down before the debounce window elapses.
    unmount()

    act(() => {
      vi.advanceTimersByTime(2000)
    })
    await flushMicrotasks()

    expect(mockApiFetch).not.toHaveBeenCalled()
  })
})
