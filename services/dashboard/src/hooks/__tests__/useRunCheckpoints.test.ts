/**
 * useRunCheckpoints - react-query polling hook coverage.
 *
 * The hook wraps useQuery: it pulls checkpoint rows for a run via
 * apiFetch (its sole I/O seam, which we mock), is inert while runId is
 * falsy (enabled:false), and re-polls every 2s while any checkpoint is
 * 'awaiting' via a refetchInterval callback. We drive it through
 * renderHook inside a fresh QueryClientProvider per test, await the async
 * fetch with waitFor, and exercise the private hasAwaiting() helper through
 * the refetchInterval option captured off the useQuery call.
 *
 * Vitest, jsdom environment (per vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { createElement, type ReactNode } from "react"
import { renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useRunCheckpoints, type RunCheckpointsResponse, type RunCheckpointRow } from "../useRunCheckpoints"

// ── apiFetch mock (the hook's only module dependency) ───────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

// ── react-query passthrough that records the options the hook builds ─────────
//
// useQuery's option export is a frozen ESM binding (vi.spyOn cannot redefine
// it), so instead we wrap the module: useQuery delegates to the real
// implementation but stashes the most recent options object so the test can
// reach the private hasAwaiting() via the refetchInterval callback.
const capturedQueryOptions: Array<Record<string, unknown>> = []
vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-query")>()
  return {
    ...actual,
    useQuery: (options: Record<string, unknown>) => {
      capturedQueryOptions.push(options)
      return actual.useQuery(options as Parameters<typeof actual.useQuery>[0])
    },
  }
})

type RefetchIntervalFn = (q: { state: { data: RunCheckpointsResponse | undefined } }) => number | false

import { apiFetch } from "../../lib/api"
const apiFetchMock = apiFetch as unknown as Mock

// ── Fixture builders ────────────────────────────────────────────────────────

function checkpoint(over: Partial<RunCheckpointRow> = {}): RunCheckpointRow {
  return {
    id: "cp-1",
    checkpoint_node_id: "node-1",
    status: "awaiting",
    upstream_snapshot: null,
    paused_at: "2026-01-01T00:00:00.000Z",
    resumed_at: null,
    resumed_by: null,
    ...over,
  }
}

function response(rows: RunCheckpointRow[]): RunCheckpointsResponse {
  return { checkpoints: rows }
}

/**
 * Fresh QueryClient per render so cache/poll state never leaks between tests.
 * retry:false makes a rejected queryFn surface as an error on the first try
 * instead of being retried several times.
 */
function makeWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
  return { queryClient, wrapper }
}

function renderRunCheckpoints(runId: string | null | undefined) {
  const { wrapper, queryClient } = makeWrapper()
  const view = renderHook(() => useRunCheckpoints(runId), { wrapper })
  return { ...view, queryClient }
}

beforeEach(() => {
  apiFetchMock.mockReset()
  capturedQueryOptions.length = 0
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Disabled (inert) when runId is falsy ────────────────────────────────────

describe("useRunCheckpoints - disabled when no runId", () => {
  it("does not fetch and stays pending when runId is null", async () => {
    const { result } = renderRunCheckpoints(null)
    // enabled:false → the query never runs.
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(result.current.fetchStatus).toBe("idle")
    expect(result.current.data).toBeUndefined()
    expect(result.current.isSuccess).toBe(false)
  })

  it("does not fetch when runId is undefined", () => {
    const { result } = renderRunCheckpoints(undefined)
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(result.current.fetchStatus).toBe("idle")
  })

  it("does not fetch when runId is an empty string", () => {
    const { result } = renderRunCheckpoints("")
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(result.current.fetchStatus).toBe("idle")
  })
})

// ── Successful load ─────────────────────────────────────────────────────────

describe("useRunCheckpoints - successful load", () => {
  it("calls apiFetch with the run-scoped checkpoints path and returns the data", async () => {
    const data = response([checkpoint({ id: "cp-a", status: "resumed" })])
    apiFetchMock.mockResolvedValue(data)

    const { result } = renderRunCheckpoints("run-123")

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toEqual(data)
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/workflows/runs/run-123/checkpoints")
  })

  it("exposes an empty checkpoints array verbatim", async () => {
    apiFetchMock.mockResolvedValue(response([]))

    const { result } = renderRunCheckpoints("run-empty")

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toEqual({ checkpoints: [] })
  })
})

// ── Error load ───────────────────────────────────────────────────────────────

describe("useRunCheckpoints - error load", () => {
  it("surfaces a rejected fetch as an error state", async () => {
    apiFetchMock.mockRejectedValue(new Error("HTTP 500"))

    const { result } = renderRunCheckpoints("run-err")

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.data).toBeUndefined()
    expect((result.current.error as Error).message).toBe("HTTP 500")
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/workflows/runs/run-err/checkpoints")
  })
})

// ── refetchInterval polling logic (hasAwaiting) ──────────────────────────────
//
// hasAwaiting is private; we reach it through the refetchInterval option the
// hook hands to useQuery. Our react-query passthrough records that options
// object, so we render the hook, pull refetchInterval off it, and invoke it
// with a stub query whose state.data we control - exercising every branch of
// hasAwaiting deterministically (no timers).

describe("useRunCheckpoints - refetchInterval / hasAwaiting", () => {
  function captureOptions(runId = "run-poll") {
    apiFetchMock.mockResolvedValue(response([]))
    renderRunCheckpoints(runId)
    const opts = capturedQueryOptions[capturedQueryOptions.length - 1]
    return opts as unknown as {
      refetchInterval: RefetchIntervalFn
      queryKey: unknown[]
      enabled: boolean
      staleTime: number
    }
  }

  it("passes the expected queryKey, enabled, and staleTime to useQuery", () => {
    const opts = captureOptions()
    expect(opts.queryKey).toEqual(["workflow-run-checkpoints", "run-poll"])
    expect(opts.enabled).toBe(true)
    expect(opts.staleTime).toBe(0)
  })

  it("polls at 2000ms while any checkpoint is awaiting", () => {
    const opts = captureOptions()
    const interval = opts.refetchInterval({
      state: { data: response([checkpoint({ status: "resumed" }), checkpoint({ id: "cp-2", status: "awaiting" })]) },
    })
    expect(interval).toBe(2000)
  })

  it("polls at 2000ms when the sole checkpoint is awaiting", () => {
    const opts = captureOptions()
    expect(opts.refetchInterval({ state: { data: response([checkpoint({ status: "awaiting" })]) } })).toBe(2000)
  })

  it("stops polling (false) once every checkpoint is resolved or cancelled", () => {
    const opts = captureOptions()
    const interval = opts.refetchInterval({
      state: { data: response([checkpoint({ status: "resumed" }), checkpoint({ id: "cp-2", status: "cancelled" })]) },
    })
    expect(interval).toBe(false)
  })

  it("stops polling (false) for an empty checkpoints array", () => {
    const opts = captureOptions()
    expect(opts.refetchInterval({ state: { data: response([]) } })).toBe(false)
  })

  it("stops polling (false) when there is no data yet", () => {
    const opts = captureOptions()
    expect(opts.refetchInterval({ state: { data: undefined } })).toBe(false)
  })
})

// ── Live polling end-to-end (real react-query timer wiring) ──────────────────

describe("useRunCheckpoints - live refetch behavior", () => {
  it("schedules another fetch after the 2s interval while awaiting, then settles", async () => {
    // First response: still awaiting → refetchInterval returns 2000.
    // Subsequent responses: all resumed → polling turns off.
    apiFetchMock
      .mockResolvedValueOnce(response([checkpoint({ status: "awaiting" })]))
      .mockResolvedValue(response([checkpoint({ status: "resumed" })]))

    const { result } = renderRunCheckpoints("run-live")

    await waitFor(() => expect(result.current.data?.checkpoints[0].status).toBe("awaiting"))
    expect(apiFetchMock).toHaveBeenCalledTimes(1)

    // The 2s poll fires a second fetch; once it returns "resumed" polling stops.
    await waitFor(() => expect(result.current.data?.checkpoints[0].status).toBe("resumed"), { timeout: 4000 })
    expect(apiFetchMock.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})

// ── Cleanup on unmount ────────────────────────────────────────────────────────

describe("useRunCheckpoints - unmount", () => {
  it("unmounts cleanly without throwing", async () => {
    apiFetchMock.mockResolvedValue(response([checkpoint({ status: "resumed" })]))
    const { result, unmount } = renderRunCheckpoints("run-unmount")
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(() => unmount()).not.toThrow()
  })
})
