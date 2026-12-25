/**
 * useRunInstances - react-query fan-out polling hook coverage.
 *
 * The hook wraps useQuery: it pulls per-element run-instance rows for a run
 * via apiFetch (its sole I/O seam, which we mock), is inert while runId is
 * falsy (enabled:false), and re-polls every 2s while any instance is still
 * 'pending' or 'running' via a refetchInterval callback. We drive it through
 * renderHook inside a fresh QueryClientProvider per test, await the async
 * fetch with waitFor, and exercise the private hasInFlight() helper through
 * the refetchInterval option captured off the useQuery call.
 *
 * Vitest, jsdom environment (per vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { createElement, type ReactNode } from "react"
import { renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { useRunInstances, type RunInstancesResponse, type RunInstanceRow } from "../useRunInstances"

// ── apiFetch mock (the hook's only module dependency) ───────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

// ── react-query passthrough that records the options the hook builds ─────────
//
// useQuery's option export is a frozen ESM binding (vi.spyOn cannot redefine
// it), so instead we wrap the module: useQuery delegates to the real
// implementation but stashes the most recent options object so the test can
// reach the private hasInFlight() via the refetchInterval callback.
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

type RefetchIntervalFn = (q: { state: { data: RunInstancesResponse | undefined } }) => number | false

import { apiFetch } from "../../lib/api"
const apiFetchMock = apiFetch as unknown as Mock

// ── Fixture builders ────────────────────────────────────────────────────────

function instance(over: Partial<RunInstanceRow> = {}): RunInstanceRow {
  return {
    id: "inst-1",
    group_node_id: "group-1",
    instance_index: 0,
    status: "running",
    input: null,
    output: null,
    error: null,
    started_at: "2026-01-01T00:00:00.000Z",
    completed_at: null,
    ...over,
  }
}

function response(rows: RunInstanceRow[]): RunInstancesResponse {
  return { instances: rows }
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

function renderRunInstances(runId: string | null | undefined) {
  const { wrapper, queryClient } = makeWrapper()
  const view = renderHook(() => useRunInstances(runId), { wrapper })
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

describe("useRunInstances - disabled when no runId", () => {
  it("does not fetch and stays idle when runId is null", async () => {
    const { result } = renderRunInstances(null)
    // enabled:false → the query never runs.
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(result.current.fetchStatus).toBe("idle")
    expect(result.current.data).toBeUndefined()
    expect(result.current.isSuccess).toBe(false)
  })

  it("does not fetch when runId is undefined", () => {
    const { result } = renderRunInstances(undefined)
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(result.current.fetchStatus).toBe("idle")
  })

  it("does not fetch when runId is an empty string", () => {
    const { result } = renderRunInstances("")
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(result.current.fetchStatus).toBe("idle")
  })

  it("reflects enabled:false in the captured useQuery options for a null runId", () => {
    renderRunInstances(null)
    const opts = capturedQueryOptions[capturedQueryOptions.length - 1] as unknown as {
      enabled: boolean
      queryKey: unknown[]
    }
    expect(opts.enabled).toBe(false)
    expect(opts.queryKey).toEqual(["workflow-run-instances", null])
  })
})

// ── Successful load ─────────────────────────────────────────────────────────

describe("useRunInstances - successful load", () => {
  it("calls apiFetch with the run-scoped instances path and returns the data", async () => {
    const data = response([instance({ id: "inst-a", status: "succeeded", completed_at: "2026-01-01T00:01:00.000Z" })])
    apiFetchMock.mockResolvedValue(data)

    const { result } = renderRunInstances("run-123")

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toEqual(data)
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/workflows/runs/run-123/instances")
  })

  it("exposes an empty instances array verbatim", async () => {
    apiFetchMock.mockResolvedValue(response([]))

    const { result } = renderRunInstances("run-empty")

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toEqual({ instances: [] })
  })

  it("returns a multi-instance fan-out payload across mixed terminal statuses", async () => {
    const data = response([
      instance({ id: "i0", instance_index: 0, status: "succeeded", completed_at: "2026-01-01T00:02:00.000Z" }),
      instance({ id: "i1", instance_index: 1, status: "failed", error: "boom" }),
      instance({ id: "i2", instance_index: 2, status: "skipped" }),
    ])
    apiFetchMock.mockResolvedValue(data)

    const { result } = renderRunInstances("run-mixed")

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.instances).toHaveLength(3)
    expect(result.current.data?.instances[1].error).toBe("boom")
  })
})

// ── Error load ───────────────────────────────────────────────────────────────

describe("useRunInstances - error load", () => {
  it("surfaces a rejected fetch as an error state", async () => {
    apiFetchMock.mockRejectedValue(new Error("HTTP 500"))

    const { result } = renderRunInstances("run-err")

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.data).toBeUndefined()
    expect((result.current.error as Error).message).toBe("HTTP 500")
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/workflows/runs/run-err/instances")
  })
})

// ── refetchInterval polling logic (hasInFlight) ──────────────────────────────
//
// hasInFlight is private; we reach it through the refetchInterval option the
// hook hands to useQuery. Our react-query passthrough records that options
// object, so we render the hook, pull refetchInterval off it, and invoke it
// with a stub query whose state.data we control - exercising every branch of
// hasInFlight deterministically (no timers).

describe("useRunInstances - refetchInterval / hasInFlight", () => {
  function captureOptions(runId = "run-poll") {
    apiFetchMock.mockResolvedValue(response([]))
    renderRunInstances(runId)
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
    expect(opts.queryKey).toEqual(["workflow-run-instances", "run-poll"])
    expect(opts.enabled).toBe(true)
    expect(opts.staleTime).toBe(0)
  })

  it("polls at 2000ms while any instance is pending", () => {
    const opts = captureOptions()
    const interval = opts.refetchInterval({
      state: { data: response([instance({ status: "succeeded" }), instance({ id: "i2", status: "pending" })]) },
    })
    expect(interval).toBe(2000)
  })

  it("polls at 2000ms while any instance is running", () => {
    const opts = captureOptions()
    const interval = opts.refetchInterval({
      state: { data: response([instance({ status: "failed" }), instance({ id: "i2", status: "running" })]) },
    })
    expect(interval).toBe(2000)
  })

  it("polls at 2000ms when the sole instance is running", () => {
    const opts = captureOptions()
    expect(opts.refetchInterval({ state: { data: response([instance({ status: "running" })]) } })).toBe(2000)
  })

  it("stops polling (false) once every instance reaches a terminal state", () => {
    const opts = captureOptions()
    const interval = opts.refetchInterval({
      state: {
        data: response([
          instance({ status: "succeeded" }),
          instance({ id: "i2", status: "failed" }),
          instance({ id: "i3", status: "skipped" }),
        ]),
      },
    })
    expect(interval).toBe(false)
  })

  it("stops polling (false) for an empty instances array", () => {
    const opts = captureOptions()
    expect(opts.refetchInterval({ state: { data: response([]) } })).toBe(false)
  })

  it("stops polling (false) when there is no data yet", () => {
    const opts = captureOptions()
    expect(opts.refetchInterval({ state: { data: undefined } })).toBe(false)
  })
})

// ── Live polling end-to-end (real react-query timer wiring) ──────────────────

describe("useRunInstances - live refetch behavior", () => {
  it("schedules another fetch after the 2s interval while in-flight, then settles", async () => {
    // First response: still running → refetchInterval returns 2000.
    // Subsequent responses: all succeeded → polling turns off.
    apiFetchMock
      .mockResolvedValueOnce(response([instance({ status: "running" })]))
      .mockResolvedValue(response([instance({ status: "succeeded" })]))

    const { result } = renderRunInstances("run-live")

    await waitFor(() => expect(result.current.data?.instances[0].status).toBe("running"))
    expect(apiFetchMock).toHaveBeenCalledTimes(1)

    // The 2s poll fires a second fetch; once it returns "succeeded" polling stops.
    await waitFor(() => expect(result.current.data?.instances[0].status).toBe("succeeded"), { timeout: 4000 })
    expect(apiFetchMock.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})

// ── Cleanup on unmount ────────────────────────────────────────────────────────

describe("useRunInstances - unmount", () => {
  it("unmounts cleanly without throwing", async () => {
    apiFetchMock.mockResolvedValue(response([instance({ status: "succeeded" })]))
    const { result, unmount } = renderRunInstances("run-unmount")
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(() => unmount()).not.toThrow()
  })
})
