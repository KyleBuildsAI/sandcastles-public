/**
 * useTasks module - React-Query hook coverage.
 *
 * Every hook in useTasks.ts wraps useQuery/useMutation and its sole I/O seam
 * is `apiFetch` from "../lib/api", which we mock. We drive each hook through
 * renderHook inside a fresh, retry-disabled QueryClientProvider per test and
 * await the async fetch/mutation with waitFor / mutateAsync. Coverage:
 *   - buildParams() across every branch (defaults, status, orchestrated,
 *     explicit limit/offset) - exercised via the URL useTasks hands apiFetch.
 *   - useStatus / useAssistants: load + endpoint + queryKey.
 *   - useTasks: loading, success, empty, error, distinct-filter cache keys.
 *   - useTask: enabled gate (falsy id), load, and the refetchInterval callback
 *     (terminal → false, otherwise 3000) reached via a react-query passthrough
 *     that records the options object.
 *   - useSubmitTask / useChat / useResolveApproval: mutationFn method+body+path,
 *     success, the onSuccess invalidateQueries keys, and the error path.
 *   - cleanup on unmount.
 *
 * Vitest, jsdom environment (per vitest.config.ts). The file is `.test.ts`
 * (no JSX), so the provider wrapper is built with React.createElement.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { createElement, type ReactNode } from "react"
import { renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

// ── apiFetch mock (the hooks' only module dependency) ───────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

// ── react-query passthrough that records the options each hook builds ────────
//
// useQuery's option export is a frozen ESM binding, so we wrap the module:
// useQuery/useMutation delegate to the real implementation but stash the most
// recent options object. This lets us reach useTask's private refetchInterval
// callback (and assert queryKey/enabled) without timers.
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

import { apiFetch } from "../../lib/api"
import {
  useStatus,
  useAssistants,
  useTasks,
  useTask,
  useSubmitTask,
  useChat,
  useResolveApproval,
} from "../useTasks"
import type { Task, TaskDetail, TaskListResponse, AssistantListItem } from "../../types/api"

const apiFetchMock = apiFetch as unknown as Mock

type RefetchIntervalFn = (q: { state: { data: TaskDetail | undefined } }) => number | false

// ── Fixture builders ────────────────────────────────────────────────────────

function task(over: Partial<Task> = {}): Task {
  return {
    id: "t1",
    status: "running",
    message: "Do the thing",
    is_orchestrated: false,
    plan: null,
    result: null,
    model_used: null,
    error_details: null,
    created_at: "2026-01-01T00:00:00.000Z",
    completed_at: null,
    assistant_id: null,
    schedule_id: null,
    ...over,
  }
}

function taskDetail(over: Partial<TaskDetail> = {}): TaskDetail {
  return {
    ...task(),
    subtasks: [],
    conversation_id: null,
    approval_pending: null,
    ...over,
  }
}

function taskList(rows: Task[], total = rows.length): TaskListResponse {
  return { tasks: rows, total }
}

function assistant(over: Partial<AssistantListItem> = {}): AssistantListItem {
  return {
    id: "a1",
    name: "Researcher",
    slug: "researcher",
    description: "Finds things",
    model: "gpt",
    is_default: true,
    enabled: true,
    routing_tier: "fast",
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
  capturedQueryOptions.length = 0
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── useStatus ────────────────────────────────────────────────────────────────

describe("useStatus", () => {
  it("fetches /v1/status and exposes the payload", async () => {
    apiFetchMock.mockResolvedValue({ queue: 3, online: true })
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useStatus(), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toEqual({ queue: 3, online: true })
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/status")
  })

  it("uses the ['status'] queryKey and a 30s refetchInterval", () => {
    apiFetchMock.mockReturnValue(new Promise(() => {}))
    const { wrapper } = makeWrapper()

    renderHook(() => useStatus(), { wrapper })

    const opts = capturedQueryOptions[capturedQueryOptions.length - 1]
    expect(opts.queryKey).toEqual(["status"])
    expect(opts.refetchInterval).toBe(30000)
  })

  it("surfaces a status fetch error", async () => {
    apiFetchMock.mockRejectedValue(new Error("HTTP 503"))
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useStatus(), { wrapper })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect((result.current.error as Error).message).toBe("HTTP 503")
  })
})

// ── useAssistants ─────────────────────────────────────────────────────────────

describe("useAssistants", () => {
  it("fetches /v1/assistants and returns the list", async () => {
    apiFetchMock.mockResolvedValue({ assistants: [assistant({ id: "a1" }), assistant({ id: "a2", is_default: false })] })
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useAssistants(), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.assistants).toHaveLength(2)
    expect(result.current.data?.assistants[0].id).toBe("a1")
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/assistants")
  })

  it("handles an empty assistants list and keys as ['assistants']", async () => {
    apiFetchMock.mockResolvedValue({ assistants: [] })
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useAssistants(), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.assistants).toEqual([])
    const opts = capturedQueryOptions[capturedQueryOptions.length - 1]
    expect(opts.queryKey).toEqual(["assistants"])
  })
})

// ── useTasks - buildParams branches via the requested URL ────────────────────

describe("useTasks - query params (buildParams)", () => {
  it("uses default limit=20 & offset=0 when no filters are given", async () => {
    apiFetchMock.mockResolvedValue(taskList([]))
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useTasks(), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/tasks?limit=20&offset=0")
  })

  it("encodes a status filter", async () => {
    apiFetchMock.mockResolvedValue(taskList([]))
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useTasks({ status: "completed" }), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/tasks?status=completed&limit=20&offset=0")
  })

  it("encodes an orchestrated filter", async () => {
    apiFetchMock.mockResolvedValue(taskList([]))
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useTasks({ orchestrated: "true" }), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/tasks?orchestrated=true&limit=20&offset=0")
  })

  it("honors explicit limit and offset and combines every filter", async () => {
    apiFetchMock.mockResolvedValue(taskList([]))
    const { wrapper } = makeWrapper()

    const { result } = renderHook(
      () => useTasks({ status: "failed", orchestrated: "false", limit: 5, offset: 10 }),
      { wrapper },
    )

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/v1/tasks?status=failed&orchestrated=false&limit=5&offset=10",
    )
  })
})

// ── useTasks - lifecycle ──────────────────────────────────────────────────────

describe("useTasks - lifecycle", () => {
  it("starts pending before the fetch resolves", () => {
    apiFetchMock.mockReturnValue(new Promise(() => {}))
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useTasks(), { wrapper })

    expect(result.current.isPending).toBe(true)
    expect(result.current.data).toBeUndefined()
    expect(result.current.isError).toBe(false)
  })

  it("exposes the loaded tasks and total on success", async () => {
    apiFetchMock.mockResolvedValue(taskList([task({ id: "t1" }), task({ id: "t2", status: "completed" })], 42))
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useTasks(), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data?.tasks).toHaveLength(2)
    expect(result.current.data?.tasks[1].status).toBe("completed")
    expect(result.current.data?.total).toBe(42)
  })

  it("handles an empty task list", async () => {
    apiFetchMock.mockResolvedValue(taskList([]))
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useTasks(), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toEqual({ tasks: [], total: 0 })
  })

  it("surfaces a fetch error (retry disabled)", async () => {
    apiFetchMock.mockRejectedValue(new Error("HTTP 500"))
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useTasks(), { wrapper })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect((result.current.error as Error).message).toBe("HTTP 500")
    expect(result.current.data).toBeUndefined()
  })

  it("keys distinct filters into independent cache entries", async () => {
    apiFetchMock.mockResolvedValue(taskList([]))
    const { queryClient, wrapper } = makeWrapper()

    const a = renderHook(() => useTasks({ status: "running" }), { wrapper })
    const b = renderHook(() => useTasks({ status: "completed" }), { wrapper })

    await waitFor(() => expect(a.result.current.isSuccess).toBe(true))
    await waitFor(() => expect(b.result.current.isSuccess).toBe(true))

    const keys = queryClient.getQueryCache().getAll().map((q) => q.queryKey)
    expect(keys).toContainEqual(["tasks", { status: "running" }])
    expect(keys).toContainEqual(["tasks", { status: "completed" }])
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/tasks?status=running&limit=20&offset=0")
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/tasks?status=completed&limit=20&offset=0")
  })

  it("unmounts cleanly without triggering further fetches", async () => {
    apiFetchMock.mockResolvedValue(taskList([]))
    const { wrapper } = makeWrapper()

    const { result, unmount } = renderHook(() => useTasks(), { wrapper })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    const callsBeforeUnmount = apiFetchMock.mock.calls.length

    expect(() => unmount()).not.toThrow()
    expect(apiFetchMock.mock.calls.length).toBe(callsBeforeUnmount)
  })
})

// ── useTask - enabled gate + load ─────────────────────────────────────────────

describe("useTask - enabled gate and load", () => {
  it("is inert (does not fetch) when id is an empty string", () => {
    apiFetchMock.mockResolvedValue(taskDetail())
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useTask(""), { wrapper })

    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(result.current.fetchStatus).toBe("idle")
    expect(result.current.data).toBeUndefined()

    const opts = capturedQueryOptions[capturedQueryOptions.length - 1]
    expect(opts.enabled).toBe(false)
    expect(opts.queryKey).toEqual(["task", ""])
  })

  it("fetches the id-scoped task detail and returns it", async () => {
    const detail = taskDetail({ id: "task-9", status: "running", subtasks: [] })
    apiFetchMock.mockResolvedValue(detail)
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useTask("task-9"), { wrapper })

    await waitFor(() => expect(result.current.isSuccess).toBe(true))
    expect(result.current.data).toEqual(detail)
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/tasks/task-9")

    const opts = capturedQueryOptions[capturedQueryOptions.length - 1]
    expect(opts.enabled).toBe(true)
    expect(opts.queryKey).toEqual(["task", "task-9"])
  })

  it("surfaces a task-detail fetch error", async () => {
    apiFetchMock.mockRejectedValue(new Error("HTTP 404"))
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useTask("missing"), { wrapper })

    await waitFor(() => expect(result.current.isError).toBe(true))
    expect((result.current.error as Error).message).toBe("HTTP 404")
  })
})

// ── useTask - refetchInterval (terminal-state polling stop) ───────────────────
//
// The refetchInterval callback is reached through the recorded options object
// so we can exercise every branch deterministically (no timers).

describe("useTask - refetchInterval", () => {
  function captureRefetchInterval(id = "task-poll"): RefetchIntervalFn {
    apiFetchMock.mockResolvedValue(taskDetail({ id }))
    const { wrapper } = makeWrapper()
    renderHook(() => useTask(id), { wrapper })
    const opts = capturedQueryOptions[capturedQueryOptions.length - 1]
    return opts.refetchInterval as RefetchIntervalFn
  }

  it("polls every 3000ms while the task is still running", () => {
    const refetchInterval = captureRefetchInterval()
    expect(refetchInterval({ state: { data: taskDetail({ status: "running" }) } })).toBe(3000)
  })

  it("keeps polling when there is no data yet", () => {
    const refetchInterval = captureRefetchInterval()
    expect(refetchInterval({ state: { data: undefined } })).toBe(3000)
  })

  it("stops polling (false) once the task is completed", () => {
    const refetchInterval = captureRefetchInterval()
    expect(refetchInterval({ state: { data: taskDetail({ status: "completed" }) } })).toBe(false)
  })

  it("stops polling (false) once the task has failed", () => {
    const refetchInterval = captureRefetchInterval()
    expect(refetchInterval({ state: { data: taskDetail({ status: "failed" }) } })).toBe(false)
  })

  it("stops polling (false) once the task is cancelled", () => {
    const refetchInterval = captureRefetchInterval()
    expect(refetchInterval({ state: { data: taskDetail({ status: "cancelled" }) } })).toBe(false)
  })
})

// ── useSubmitTask ─────────────────────────────────────────────────────────────

describe("useSubmitTask", () => {
  it("POSTs the message+assistant body to /v1/tasks and returns the task id", async () => {
    apiFetchMock.mockResolvedValue({ task_id: "new-task-1" })
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useSubmitTask(), { wrapper })

    const returned = await result.current.mutateAsync({ message: "Research X", assistant: "researcher" })

    expect(returned).toEqual({ task_id: "new-task-1" })
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/tasks", {
      method: "POST",
      body: JSON.stringify({ message: "Research X", assistant: "researcher" }),
    })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
  })

  it("invalidates the ['tasks'] queries on success", async () => {
    apiFetchMock.mockResolvedValue({ task_id: "new-task-2" })
    const { queryClient, wrapper } = makeWrapper()
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    const { result } = renderHook(() => useSubmitTask(), { wrapper })
    await result.current.mutateAsync({ message: "Hi" })

    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["tasks"] }))
  })

  it("refetches an active tasks list after submit invalidates its key", async () => {
    const { queryClient, wrapper } = makeWrapper()

    apiFetchMock.mockResolvedValue(taskList([task({ id: "t1" })]))
    const list = renderHook(() => useTasks(), { wrapper })
    await waitFor(() => expect(list.result.current.isSuccess).toBe(true))
    const fetchesAfterLoad = apiFetchMock.mock.calls.length

    apiFetchMock.mockResolvedValueOnce({ task_id: "t2" })
    const submit = renderHook(() => useSubmitTask(), { wrapper })
    await submit.result.current.mutateAsync({ message: "another" })

    await waitFor(() => expect(apiFetchMock.mock.calls.length).toBeGreaterThan(fetchesAfterLoad + 1))
  })

  it("surfaces the mutation error and does not invalidate", async () => {
    apiFetchMock.mockRejectedValue(new Error("HTTP 422"))
    const { queryClient, wrapper } = makeWrapper()
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    const { result } = renderHook(() => useSubmitTask(), { wrapper })

    await expect(result.current.mutateAsync({ message: "bad" })).rejects.toThrow("HTTP 422")
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})

// ── useChat ───────────────────────────────────────────────────────────────────

describe("useChat", () => {
  it("POSTs message/assistant/conversation_id to /v1/chat and returns the payload", async () => {
    apiFetchMock.mockResolvedValue({ reply: "hello there" })
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useChat(), { wrapper })

    const returned = await result.current.mutateAsync({
      message: "Hello",
      assistant: "researcher",
      conversation_id: "conv-1",
    })

    expect(returned).toEqual({ reply: "hello there" })
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/chat", {
      method: "POST",
      body: JSON.stringify({ message: "Hello", assistant: "researcher", conversation_id: "conv-1" }),
    })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
  })

  it("works with just a message and surfaces an error path", async () => {
    apiFetchMock.mockRejectedValue(new Error("HTTP 500"))
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useChat(), { wrapper })

    await expect(result.current.mutateAsync({ message: "Bare" })).rejects.toThrow("HTTP 500")
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/chat", {
      method: "POST",
      body: JSON.stringify({ message: "Bare" }),
    })
    await waitFor(() => expect(result.current.isError).toBe(true))
  })
})

// ── useResolveApproval ────────────────────────────────────────────────────────

describe("useResolveApproval", () => {
  it("POSTs the decision+pin to the approval endpoint (id stays in the path, not the body)", async () => {
    apiFetchMock.mockResolvedValue({ ok: true })
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useResolveApproval(), { wrapper })

    const returned = await result.current.mutateAsync({ id: "ap-1", decision: "approved", pin: "1234" })

    expect(returned).toEqual({ ok: true })
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/approvals/ap-1", {
      method: "POST",
      body: JSON.stringify({ decision: "approved", pin: "1234" }),
    })
    await waitFor(() => expect(result.current.isSuccess).toBe(true))
  })

  it("handles a rejection decision without a pin (pin omitted from JSON)", async () => {
    apiFetchMock.mockResolvedValue({ ok: true })
    const { wrapper } = makeWrapper()

    const { result } = renderHook(() => useResolveApproval(), { wrapper })

    await result.current.mutateAsync({ id: "ap-2", decision: "rejected" })

    expect(apiFetchMock).toHaveBeenCalledWith("/v1/approvals/ap-2", {
      method: "POST",
      body: JSON.stringify({ decision: "rejected", pin: undefined }),
    })
  })

  it("invalidates the ['task'] queries on success", async () => {
    apiFetchMock.mockResolvedValue({ ok: true })
    const { queryClient, wrapper } = makeWrapper()
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    const { result } = renderHook(() => useResolveApproval(), { wrapper })
    await result.current.mutateAsync({ id: "ap-3", decision: "approved" })

    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["task"] }))
  })

  it("surfaces the mutation error and does not invalidate", async () => {
    apiFetchMock.mockRejectedValue(new Error("HTTP 409"))
    const { queryClient, wrapper } = makeWrapper()
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")

    const { result } = renderHook(() => useResolveApproval(), { wrapper })

    await expect(
      result.current.mutateAsync({ id: "ap-4", decision: "rejected" }),
    ).rejects.toThrow("HTTP 409")
    await waitFor(() => expect(result.current.isError).toBe(true))
    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})
