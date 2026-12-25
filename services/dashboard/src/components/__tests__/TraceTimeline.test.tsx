/**
 * TraceTimeline - React component coverage.
 *
 * TraceTimeline loads a task's execution trace via react-query (`apiFetch`
 * from ../lib/api) and renders one EventRow per trace event. Its only I/O seam
 * is `apiFetch`, which we mock; every render is wrapped in a fresh,
 * retry-disabled QueryClientProvider so query state is deterministic.
 *
 * Branch surface we cover:
 *   - Top-level query states: loading ("Loading trace..."), error ("Failed to
 *     load trace"), no-data / empty-events ("No trace events"), and the
 *     disabled-query path (empty taskId → never fetches → "No trace events").
 *   - The loaded list: the "{N} events" header + one EventRow per event.
 *   - EventRow per-type detail formatting (the switch):
 *       · llm_call - model / tokens / cost (toFixed(4)) / latency.
 *       · tool_call - tool [status] / duration, WITH and WITHOUT input_preview
 *         (the >60-char slice path).
 *       · subtask_start - key + description (the >80-char slice path).
 *       · subtask_complete - key, WITH/WITHOUT model, WITH/WITHOUT latency_ms.
 *       · subtask_fail - key + JSON-stringified error + the red-tint row bg.
 *       · approval - tier / summary / status.
 *       · log - level/component/message, with the error / warn / info
 *         level-colour branches and the error row bg.
 *       · default + unknown-type badge fallback (an out-of-map type).
 *   - The type→badge map labels (Subtask / LLM / Tool / Approval).
 *
 * The test file lives two levels under src/ (src/components/__tests__), so the
 * api module is "../../lib/api" - one extra "../" vs. the component's own
 * "../lib/api".
 *
 * Many labels (badge text like "Subtask", the per-row time string, lane-style
 * repeats) appear MULTIPLE times across rows; getByText would throw on those,
 * so they are queried with getAllByText or scoped via within(rowEl).
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"

// ── Mock the I/O seam ─────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../lib/api"
import TraceTimeline from "../TraceTimeline"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ──────────────────────────────────────────────────────────────────

interface TraceEvent {
  timestamp: string
  type: string
  details: Record<string, unknown>
}

interface TaskTrace {
  task: {
    id: string
    status: string
    input: string
    result: string | null
    created_at: string
    completed_at: string | null
  }
  plan: unknown
  events: TraceEvent[]
}

function event(over: Partial<TraceEvent> = {}): TraceEvent {
  return {
    timestamp: "2026-05-01T20:42:00.000Z",
    type: "log",
    details: {},
    ...over,
  }
}

function trace(events: TraceEvent[]): TaskTrace {
  return {
    task: {
      id: "task-1",
      status: "completed",
      input: "do the thing",
      result: "done",
      created_at: "2026-05-01T20:40:00.000Z",
      completed_at: "2026-05-01T20:45:00.000Z",
    },
    plan: { steps: [] },
    events,
  }
}

// A promise that never settles - freezes the query in its pending (loading)
// state so that UI branch renders.
function pending(): Promise<never> {
  return new Promise<never>(() => {})
}

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
}

function renderTimeline(taskId = "task-1") {
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const utils = render(<TraceTimeline taskId={taskId} />, { wrapper })
  return { ...utils, client }
}

beforeEach(() => {
  apiFetchMock.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Top-level query states ────────────────────────────────────────────────────

describe("TraceTimeline - query states", () => {
  it("renders the loading placeholder while the trace query is pending", () => {
    apiFetchMock.mockImplementation(() => pending())
    renderTimeline()
    expect(screen.getByText("Loading trace...")).toBeInTheDocument()
  })

  it("renders the error placeholder when the trace query rejects", async () => {
    apiFetchMock.mockImplementation(() => Promise.reject(new Error("boom")))
    renderTimeline()
    expect(await screen.findByText("Failed to load trace")).toBeInTheDocument()
  })

  it("renders the empty placeholder when the trace has zero events", async () => {
    apiFetchMock.mockImplementation(() => Promise.resolve(trace([])))
    renderTimeline()
    expect(await screen.findByText("No trace events")).toBeInTheDocument()
  })

  it("does not fetch and shows the empty placeholder when taskId is empty (query disabled)", async () => {
    apiFetchMock.mockImplementation(() => Promise.resolve(trace([event()])))
    renderTimeline("")
    // enabled: !!taskId is false → queryFn never runs → no data → empty state.
    expect(await screen.findByText("No trace events")).toBeInTheDocument()
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it("requests the trace endpoint for the given task id", async () => {
    apiFetchMock.mockImplementation(() => Promise.resolve(trace([event()])))
    renderTimeline("abc-123")
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/tasks/abc-123/trace"),
    )
  })
})

// ── Loaded list header ────────────────────────────────────────────────────────

describe("TraceTimeline - events header", () => {
  it("shows the event count and renders one row per event", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(
        trace([
          event({ type: "log", details: { level: "info", component: "core", message: "alpha" } }),
          event({ type: "log", details: { level: "info", component: "core", message: "beta" } }),
          event({ type: "log", details: { level: "info", component: "core", message: "gamma" } }),
        ]),
      ),
    )
    renderTimeline()
    expect(await screen.findByText("3 events")).toBeInTheDocument()
    expect(screen.getByText(/alpha/)).toBeInTheDocument()
    expect(screen.getByText(/beta/)).toBeInTheDocument()
    expect(screen.getByText(/gamma/)).toBeInTheDocument()
  })
})

// ── EventRow: llm_call ────────────────────────────────────────────────────────

describe("TraceTimeline - llm_call rows", () => {
  it("formats model, tokens, cost (4dp) and latency, with an LLM badge", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(
        trace([
          event({
            type: "llm_call",
            details: {
              model: "gpt-x",
              input_tokens: 1200,
              output_tokens: 800,
              cost_usd: 0.123456,
              latency_ms: 950,
            },
          }),
        ]),
      ),
    )
    renderTimeline()
    expect(
      await screen.findByText("gpt-x - 1200/800 tokens - $0.1235 - 950ms"),
    ).toBeInTheDocument()
    // Badge label for llm_call is "LLM".
    expect(screen.getByText("LLM")).toBeInTheDocument()
  })

  it("defaults a missing cost to $0.0000", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(
        trace([
          event({
            type: "llm_call",
            details: { model: "m", input_tokens: 1, output_tokens: 2, latency_ms: 10 },
          }),
        ]),
      ),
    )
    renderTimeline()
    expect(await screen.findByText("m - 1/2 tokens - $0.0000 - 10ms")).toBeInTheDocument()
  })
})

// ── EventRow: tool_call ───────────────────────────────────────────────────────

describe("TraceTimeline - tool_call rows", () => {
  it("formats tool/status/duration without an input preview", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(
        trace([
          event({
            type: "tool_call",
            details: { tool: "search", status: "ok", duration_ms: 42 },
          }),
        ]),
      ),
    )
    renderTimeline()
    expect(await screen.findByText("search [ok] - 42ms")).toBeInTheDocument()
    expect(screen.getByText("Tool")).toBeInTheDocument()
  })

  it("appends a 60-char-truncated input preview when present", async () => {
    const longInput = "x".repeat(120)
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(
        trace([
          event({
            type: "tool_call",
            details: { tool: "exec", status: "done", duration_ms: 5, input_preview: longInput },
          }),
        ]),
      ),
    )
    renderTimeline()
    // The preview is sliced to the first 60 chars.
    const expected = `exec [done] - 5ms - ${"x".repeat(60)}`
    expect(await screen.findByText(expected)).toBeInTheDocument()
  })
})

// ── EventRow: subtask_start ───────────────────────────────────────────────────

describe("TraceTimeline - subtask_start rows", () => {
  it("formats the key and an 80-char-truncated description", async () => {
    const longDesc = "d".repeat(120)
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(
        trace([
          event({ type: "subtask_start", details: { key: "step-1", description: longDesc } }),
        ]),
      ),
    )
    renderTimeline()
    const expected = `Started: step-1 - ${"d".repeat(80)}`
    expect(await screen.findByText(expected)).toBeInTheDocument()
    // subtask_start badge label is "Subtask".
    expect(screen.getByText("Subtask")).toBeInTheDocument()
  })

  it("renders an empty description as the trailing em-dash with nothing after it", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(trace([event({ type: "subtask_start", details: { key: "k" } })])),
    )
    renderTimeline()
    // description ?? "" → empty, so the row text is just "Started: k - ".
    expect(await screen.findByText(/Started: k -/)).toBeInTheDocument()
  })
})

// ── EventRow: subtask_complete ────────────────────────────────────────────────

describe("TraceTimeline - subtask_complete rows", () => {
  it("formats key with model and latency when both are present", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(
        trace([
          event({
            type: "subtask_complete",
            details: { key: "step-2", model: "gpt-y", latency_ms: 300 },
          }),
        ]),
      ),
    )
    renderTimeline()
    expect(await screen.findByText("Completed: step-2 (gpt-y) - 300ms")).toBeInTheDocument()
  })

  it("omits the model and latency suffixes when they are absent", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(trace([event({ type: "subtask_complete", details: { key: "step-3" } })])),
    )
    renderTimeline()
    expect(await screen.findByText("Completed: step-3")).toBeInTheDocument()
  })
})

// ── EventRow: subtask_fail ────────────────────────────────────────────────────

describe("TraceTimeline - subtask_fail rows", () => {
  it("formats the key + JSON-stringified error and tints the row red", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(
        trace([
          event({ type: "subtask_fail", details: { key: "step-4", error: "kaboom" } }),
        ]),
      ),
    )
    const { container } = renderTimeline()
    // JSON.stringify("kaboom") → "\"kaboom\"".
    const row = await screen.findByText('Failed: step-4 - "kaboom"')
    expect(row).toBeInTheDocument()
    // The failed row carries the red background tint.
    expect(container.querySelector(".bg-red-500\\/5")).not.toBeNull()
  })

  it("stringifies a missing error as an empty-string literal", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(trace([event({ type: "subtask_fail", details: { key: "step-5" } })])),
    )
    renderTimeline()
    // error ?? "" → "" → JSON.stringify("") → '""'.
    expect(await screen.findByText('Failed: step-5 - ""')).toBeInTheDocument()
  })
})

// ── EventRow: approval ────────────────────────────────────────────────────────

describe("TraceTimeline - approval rows", () => {
  it("formats tier, summary and status, with an Approval badge", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(
        trace([
          event({
            type: "approval",
            details: { tier: 2, summary: "delete files", status: "granted" },
          }),
        ]),
      ),
    )
    renderTimeline()
    expect(await screen.findByText("Tier 2: delete files [granted]")).toBeInTheDocument()
    expect(screen.getByText("Approval")).toBeInTheDocument()
  })
})

// ── EventRow: log (level colour branches) ─────────────────────────────────────

describe("TraceTimeline - log rows", () => {
  it("renders an info log row (level shown as a badge, component + message)", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(
        trace([
          event({ type: "log", details: { level: "info", component: "scheduler", message: "tick" } }),
        ]),
      ),
    )
    renderTimeline()
    // The level string is shown inside the badge span.
    expect(await screen.findByText("info")).toBeInTheDocument()
    expect(screen.getByText("[scheduler] tick")).toBeInTheDocument()
  })

  it("tints a warn log message yellow", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(
        trace([
          event({ type: "log", details: { level: "warn", component: "core", message: "careful" } }),
        ]),
      ),
    )
    const { container } = renderTimeline()
    const msg = await screen.findByText("[core] careful")
    expect(msg.className).toContain("text-yellow-400")
    // warn does not add the error row background.
    expect(container.querySelector(".bg-red-500\\/5")).toBeNull()
  })

  it("tints an error log message red and tints the row background", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(
        trace([
          event({ type: "log", details: { level: "error", component: "core", message: "exploded" } }),
        ]),
      ),
    )
    const { container } = renderTimeline()
    const msg = await screen.findByText("[core] exploded")
    expect(msg.className).toContain("text-red-400")
    expect(container.querySelector(".bg-red-500\\/5")).not.toBeNull()
  })
})

// ── EventRow: default + unknown badge fallback ────────────────────────────────

describe("TraceTimeline - unknown / default rows", () => {
  it("falls back to a JSON-stringified detail blob and uses the raw type as the badge", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(
        trace([
          event({ type: "mystery_event", details: { foo: "bar", n: 1 } }),
        ]),
      ),
    )
    renderTimeline()
    // default case → JSON.stringify(details).slice(0,100).
    expect(await screen.findByText('{"foo":"bar","n":1}')).toBeInTheDocument()
    // No typeBadge entry → label falls back to the raw event.type.
    expect(screen.getByText("mystery_event")).toBeInTheDocument()
  })
})

// ── A mixed, all-types-on smoke render ────────────────────────────────────────

describe("TraceTimeline - mixed smoke render", () => {
  it("renders a heterogeneous trace and de-duplicates the repeated Subtask badge", async () => {
    apiFetchMock.mockImplementation(() =>
      Promise.resolve(
        trace([
          event({ type: "subtask_start", details: { key: "a", description: "begin" } }),
          event({ type: "llm_call", details: { model: "m", input_tokens: 1, output_tokens: 1, cost_usd: 0.01, latency_ms: 1 } }),
          event({ type: "tool_call", details: { tool: "t", status: "ok", duration_ms: 1 } }),
          event({ type: "subtask_complete", details: { key: "a" } }),
          event({ type: "approval", details: { tier: 1, summary: "s", status: "ok" } }),
          event({ type: "log", details: { level: "info", component: "c", message: "m" } }),
        ]),
      ),
    )
    renderTimeline()
    expect(await screen.findByText("6 events")).toBeInTheDocument()
    // "Subtask" appears for both the start and complete rows → must use getAllByText.
    expect(screen.getAllByText("Subtask")).toHaveLength(2)
    // The singleton badges still resolve uniquely.
    expect(screen.getByText("LLM")).toBeInTheDocument()
    expect(screen.getByText("Tool")).toBeInTheDocument()
    expect(screen.getByText("Approval")).toBeInTheDocument()
  })
})
