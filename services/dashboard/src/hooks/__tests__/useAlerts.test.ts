/**
 * useAlerts / useAcknowledgeAlert - React-Query hook coverage.
 *
 * The hook's only I/O seam is `apiFetch` from "../lib/api", so we mock that
 * module and drive each query/mutation through renderHook with a fresh
 * QueryClient per test. We cover:
 *   - buildParams() across every filter branch (default, severity-only,
 *     acknowledged-only, both, and the "all" sentinels that are dropped).
 *   - useAlerts: initial loading state, successful load, empty load, error
 *     load, and the queryKey composition that buildParams feeds.
 *   - useAcknowledgeAlert: mutationFn args/method, success path returning the
 *     alert, invalidateQueries on the ["kairos-alerts"] key, and the error path.
 *
 * Vitest, jsdom environment (per vitest.config.ts). The file is `.test.ts`
 * (no JSX), so the provider wrapper is built with React.createElement.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { createElement, type ReactNode } from "react"
import { renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

// ── apiFetch mock (the hook's only module dependency) ───────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../lib/api"
import { useAlerts, useAcknowledgeAlert, type AlertRow, type AlertsResponse } from "../useAlerts"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ────────────────────────────────────────────────────────────────

function alertRow(over: Partial<AlertRow> = {}): AlertRow {
  return {
    id: "a1",
    detector_id: "det-1",
    dedupe_key: "k1",
    severity: "warn",
    title: "Disk pressure",
    body: "Pool at 95%",
    context: { pool: "tank" },
    first_seen_at: "2026-01-01T00:00:00.000Z",
    last_seen_at: "2026-01-01T00:05:00.000Z",
    occurrence_count: 3,
    acknowledged_at: null,
    acknowledged_by: null,
    resolved_at: null,
    ...over,
  }
}

// ── Provider wrapper: a fresh, retry-disabled QueryClient per render ─────────

function makeWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  })
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
  return { queryClient, wrapper }
}

beforeEach(() => {
  apiFetchMock.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── useAlerts - query param construction (buildParams branches) ──────────────

describe("useAlerts - query params", () => {
  it("fetches the bare endpoint when no filters are given", async () => {
    const data: AlertsResponse = { alerts: [] }
    apiFetchMock.mockResolvedValue(data)
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useAlerts(), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/kairos/alerts")
  })

  it("drops 'all' sentinels and fetches the bare endpoint", async () => {
    apiFetchMock.mockResolvedValue({ alerts: [] })
    const { wrapper } = makeWrapper()

    const { result } = renderHook(
      () => useAlerts({ severity: "all", acknowledged: "all" }),
      { wrapper },
    )

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/kairos/alerts")
  })

  it("encodes severity only", async () => {
    apiFetchMock.mockResolvedValue({ alerts: [] })
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useAlerts({ severity: "critical" }), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/kairos/alerts?severity=critical")
  })

  it("encodes acknowledged only", async () => {
    apiFetchMock.mockResolvedValue({ alerts: [] })
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useAlerts({ acknowledged: "false" }), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/kairos/alerts?acknowledged=false")
  })

  it("encodes both severity and acknowledged", async () => {
    apiFetchMock.mockResolvedValue({ alerts: [] })
    const { wrapper } = makeWrapper()

    const { result } = renderHook(
      () => useAlerts({ severity: "info", acknowledged: "true" }),
      { wrapper },
    )

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/kairos/alerts?severity=info&acknowledged=true")
  })
})

// ── useAlerts - lifecycle states ─────────────────────────────────────────────

describe("useAlerts - lifecycle", () => {
  it("starts in a pending/loading state before the fetch resolves", () => {
    // A never-resolving promise keeps the query pending so we can read the
    // initial state synchronously after the first render.
    apiFetchMock.mockReturnValue(new Promise(() => {}))
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useAlerts(), { wrapper })

    expect(result.current.isPending).toBe(true)
    expect(result.current.data).toBeUndefined()
    expect(result.current.isError).toBe(false)
  })

  it("exposes the loaded alerts on success", async () => {
    const rows = [alertRow({ id: "a1" }), alertRow({ id: "a2", severity: "critical" })]
    apiFetchMock.mockResolvedValue({ alerts: rows })
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useAlerts(), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.alerts).toHaveLength(2)
    expect(result.current.data?.alerts[0].id).toBe("a1")
    expect(result.current.data?.alerts[1].severity).toBe("critical")
    expect(result.current.isError).toBe(false)
  })

  it("handles an empty alert list", async () => {
    apiFetchMock.mockResolvedValue({ alerts: [] })
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useAlerts(), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.alerts).toEqual([])
  })

  it("surfaces a fetch error (retry disabled)", async () => {
    apiFetchMock.mockRejectedValue(new Error("HTTP 500"))
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useAlerts(), { wrapper })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(result.current.error).toBeInstanceOf(Error)
    expect((result.current.error as Error).message).toBe("HTTP 500")
    expect(result.current.data).toBeUndefined()
  })

  it("does not refetch across unmount and cleans up", async () => {
    apiFetchMock.mockResolvedValue({ alerts: [] })
    const { wrapper } = makeWrapper()

    const { result, unmount } = renderHook(() => useAlerts(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    const callsBeforeUnmount = apiFetchMock.mock.calls.length

    unmount()
    // No further fetches should be triggered synchronously by unmount.
    expect(apiFetchMock.mock.calls.length).toBe(callsBeforeUnmount)
  })

  it("keys distinct filters into independent cache entries", async () => {
    apiFetchMock.mockResolvedValue({ alerts: [] })
    const { queryClient, wrapper } = makeWrapper()

    const a = renderHook(() => useAlerts({ severity: "info" }), { wrapper })
    const b = renderHook(() => useAlerts({ severity: "critical" }), { wrapper })

    await waitFor(() => expect(a.result.current.isSuccess).toBe(true))
    await waitFor(() => expect(b.result.current.isSuccess).toBe(true))

    // Two distinct queryKeys → two cache entries → two fetches.
    const keys = queryClient.getQueryCache().getAll().map((q) => q.queryKey)
    expect(keys).toContainEqual(["kairos-alerts", "info", "all"])
    expect(keys).toContainEqual(["kairos-alerts", "critical", "all"])
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/kairos/alerts?severity=info")
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/kairos/alerts?severity=critical")
  })
})

// ── useAcknowledgeAlert ──────────────────────────────────────────────────────

describe("useAcknowledgeAlert", () => {
  it("POSTs to the acknowledge endpoint with the alert id and returns the alert", async () => {
    const acked = alertRow({ id: "a9", acknowledged_by: "alex", acknowledged_at: "2026-01-02T00:00:00.000Z" })
    apiFetchMock.mockResolvedValue({ alert: acked })
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useAcknowledgeAlert(), { wrapper })

    const returned = await result.current.mutateAsync("a9")

    expect(apiFetchMock).toHaveBeenCalledWith(
      "/v1/kairos/alerts/a9/acknowledge",
      { method: "POST" },
    )
    expect(returned.alert.id).toBe("a9")
    expect(returned.alert.acknowledged_by).toBe("alex")
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
  })

  it("invalidates the kairos-alerts queries on success", async () => {
    apiFetchMock.mockResolvedValue({ alert: alertRow({ id: "a3" }) })
    const { queryClient, wrapper } = makeWrapper()
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    const { result } = renderHook(() => useAcknowledgeAlert(), { wrapper })
    await result.current.mutateAsync("a3")

    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["kairos-alerts"] }),
    )
  })

  it("re-runs the alerts query after an acknowledge invalidates its key", async () => {
    // Wire an alerts query and the mutation against the SAME client so the
    // onSuccess invalidate actually triggers a refetch of the list.
    const { queryClient, wrapper } = makeWrapper()

    apiFetchMock.mockResolvedValue({ alerts: [alertRow({ id: "a1" })] })
    const list = renderHook(() => useAlerts(), { wrapper })
    await waitFor(() => expect(list.result.current.isSuccess).toBe(true))
    const fetchesAfterLoad = apiFetchMock.mock.calls.length

    apiFetchMock.mockResolvedValueOnce({ alert: alertRow({ id: "a1", acknowledged_by: "alex" }) })
    const ack = renderHook(() => useAcknowledgeAlert(), { wrapper })
    await ack.result.current.mutateAsync("a1")

    // The invalidate should cause the active alerts query to refetch.
    await waitFor(() => expect(apiFetchMock.mock.calls.length).toBeGreaterThan(fetchesAfterLoad + 1))
    expect(queryClient.getQueryCache().find({ queryKey: ["kairos-alerts", "all", "all"] })).toBeDefined()
  })

  it("surfaces the mutation error and does not invalidate", async () => {
    apiFetchMock.mockRejectedValue(new Error("HTTP 403"))
    const { queryClient, wrapper } = makeWrapper()
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    const { result } = renderHook(() => useAcknowledgeAlert(), { wrapper })

    await expect(result.current.mutateAsync("nope")).rejects.toThrow("HTTP 403")
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect((result.current.error as Error).message).toBe("HTTP 403")
    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})
