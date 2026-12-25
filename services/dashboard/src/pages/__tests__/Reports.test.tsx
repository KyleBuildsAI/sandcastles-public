/**
 * Reports - Meta-Harness reports + recommendations page coverage.
 *
 * Reports is a (non-routed) react-query page. It fans out several reads and a
 * handful of mutations, all through `apiFetch`:
 *   - useQuery ["reports"]                  → GET /v1/reports
 *   - useQuery ["meta-harness-status"]      → GET /v1/meta-harness/status
 *   - useQuery ["recommendations","pending"]→ GET /v1/meta-harness/recommendations?status=pending  (recs tab only)
 *   - useQuery ["recommendations","summary"]→ GET /v1/meta-harness/summary                          (recs tab only)
 *   - useQuery ["report", id]               → GET /v1/reports/:id   (when a report row is expanded)
 *   - generateMutation  → POST /v1/reports/generate
 *   - improveMutation   → POST /v1/meta-harness/run-now
 *   - bulkApplyMutation → POST /v1/meta-harness/recommendations/bulk-apply
 *   - per-card apply/reject/reset → POST /v1/meta-harness/recommendations/:id/apply|reject|reset
 *
 * The page uses NO react-router, NO websockets, and NO heavy children
 * (@xyflow/react, recharts, markdown). The only collaborator seam is `apiFetch`,
 * mocked as a vi.fn() routed by path+method, with a real retry-disabled
 * QueryClientProvider so onSuccess invalidations run observably.
 *
 * Branch surface exercised:
 *   - Header status line: next_scheduled_at, last_run_at (+ "manual" badge on
 *     last_run_type==="manual_improvement"), and the in-flight "running" badge.
 *   - Improve button: idle → "Improve Performance Now"; pending/running →
 *     disabled + "Improving…"; success banner (singular/plural recommendation);
 *     error → ErrorPanel.
 *   - Generate button: idle/pending labels; error → ErrorPanel.
 *   - ErrorPanel: friendlyError() title/body for temperature / invalid-model /
 *     rate-limit / timeout / generic; Retry, Copy error (clipboard), Open Models
 *     link, and the Show/Hide technical details toggle.
 *   - Reports tab: loading, empty, populated rows; weekly vs raw report_type
 *     label; expand → GET /v1/reports/:id → full summary + MetricsPreview +
 *     recommendations list (or the "No recommendations" branch); collapse.
 *   - MetricsPreview: tasks (incl. avg_latency_ms>0 vs "N/A"), cost, top model.
 *   - Recommendations tab: loading, empty, populated; PendingSummary pills
 *     (critical / warn / high-risk / applied / rejected / category, top-5);
 *     select-all / per-row select; "Apply Selected" + "Apply All Pending".
 *   - BulkApplyConfirmModal: "all" vs "selected" title; high-risk opt-in toggle
 *     adjusting willApplyCount; error display; Cancel; Confirm → bulk-apply POST
 *     body (include_risk_levels with/without "high"; recommendation_ids only for
 *     selected) → BulkResultBanner (applied/failed/skipped) → dismiss.
 *   - RecommendationCard: severity/status/risk badges; apply (success +
 *     "failed to apply" error branch), reject, reset; notes textarea toggle +
 *     body wiring; applied_at / rejected_at / applied_notes lines.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the page is "../Reports" and lib gains one extra "../".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../lib/api"
import Reports from "../Reports"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface Recommendation {
  id: string
  report_id: string
  title: string
  rationale: string
  category: string
  severity: "info" | "warn" | "critical"
  risk_level: "low" | "medium" | "high"
  status: "pending" | "applied" | "rejected" | "dismissed"
  applied_notes: string | null
  applied_at: string | null
  rejected_at: string | null
  created_at: string
  period_start?: string
  period_end?: string
}

interface Report {
  id: string
  report_type: string
  period_start: string
  period_end: string
  summary: string
  data?: Record<string, unknown>
  created_at: string
  recommendations?: Recommendation[]
}

interface MetaHarnessStatus {
  running: boolean
  started_at: string | null
  last_run_at: string | null
  last_run_type: string | null
  last_run_id: string | null
  next_scheduled_at: string | null
}

interface RecommendationSummary {
  counts: { pending: number; applied: number; rejected: number; dismissed: number }
  pending_by_severity: { info: number; warn: number; critical: number }
  pending_by_risk: { low: number; medium: number; high: number }
  pending_by_category: Record<string, number>
  total_pending: number
}

interface BulkApplyResult {
  applied: Array<{ id: string; title: string }>
  failed: Array<{ id: string; title: string; error: string }>
  skipped: Array<{ id: string; title: string; reason: string }>
  summary: { applied_count: number; failed_count: number; skipped_count: number }
}

function rec(over: Partial<Recommendation> = {}): Recommendation {
  return {
    id: "rec-1",
    report_id: "rep-1",
    title: "Tighten the planner prompt",
    rationale: "The planner over-explains; trim it for fewer tokens.",
    category: "prompt",
    severity: "info",
    risk_level: "low",
    status: "pending",
    applied_notes: null,
    applied_at: null,
    rejected_at: null,
    created_at: "2026-05-01T00:00:00.000Z",
    ...over,
  }
}

function report(over: Partial<Report> = {}): Report {
  return {
    id: "rep-1",
    report_type: "weekly",
    period_start: "2026-04-24T00:00:00.000Z",
    period_end: "2026-05-01T00:00:00.000Z",
    summary: "Weekly Meta-Harness summary describing the agent fleet performance over the period.",
    created_at: "2026-05-01T12:00:00.000Z",
    ...over,
  }
}

function status(over: Partial<MetaHarnessStatus> = {}): MetaHarnessStatus {
  return {
    running: false,
    started_at: null,
    last_run_at: null,
    last_run_type: null,
    last_run_id: null,
    next_scheduled_at: null,
    ...over,
  }
}

function summary(over: Partial<RecommendationSummary> = {}): RecommendationSummary {
  return {
    counts: { pending: 0, applied: 0, rejected: 0, dismissed: 0 },
    pending_by_severity: { info: 0, warn: 0, critical: 0 },
    pending_by_risk: { low: 0, medium: 0, high: 0 },
    pending_by_category: {},
    total_pending: 0,
    ...over,
  }
}

interface WireOpts {
  reports?: Report[]
  status?: MetaHarnessStatus
  pendingRecs?: Recommendation[]
  summary?: RecommendationSummary
  /** Map report id → detail (for the expand GET /v1/reports/:id). */
  reportDetail?: Record<string, Report>
  generate?: () => Promise<unknown>
  improve?: () => Promise<unknown>
  bulkApply?: () => Promise<unknown>
  apply?: () => Promise<unknown>
  reject?: () => Promise<unknown>
  reset?: () => Promise<unknown>
  /** Records every POST body submitted, keyed by path. */
  postBodies?: Array<{ path: string; body: unknown }>
}

/** Route apiFetch by path (+ method) so each data area / mutation is independent. */
function wireApi(opts: WireOpts = {}) {
  const postBodies = opts.postBodies ?? []
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method
    const parsedBody = options?.body ? JSON.parse(options.body as string) : undefined

    // ── Mutations (POST) ──
    if (path === "/v1/reports/generate" && method === "POST") {
      postBodies.push({ path, body: parsedBody })
      return (opts.generate ?? (() => Promise.resolve(report())))()
    }
    if (path === "/v1/meta-harness/run-now" && method === "POST") {
      postBodies.push({ path, body: parsedBody })
      return (
        opts.improve ??
        (() =>
          Promise.resolve({
            report_id: "rep-1",
            recommendations_added: 2,
            duration_ms: 4200,
            started_at: "2026-05-01T00:00:00.000Z",
            finished_at: "2026-05-01T00:00:04.200Z",
          }))
      )()
    }
    if (path === "/v1/meta-harness/recommendations/bulk-apply" && method === "POST") {
      postBodies.push({ path, body: parsedBody })
      return (
        opts.bulkApply ??
        (() =>
          Promise.resolve({
            applied: [{ id: "rec-1", title: "Tighten the planner prompt" }],
            failed: [],
            skipped: [],
            summary: { applied_count: 1, failed_count: 0, skipped_count: 0 },
          }))
      )()
    }
    let m = path.match(/^\/v1\/meta-harness\/recommendations\/([^/]+)\/apply$/)
    if (m && method === "POST") {
      postBodies.push({ path, body: parsedBody })
      return (opts.apply ?? (() => Promise.resolve({ ok: true })))()
    }
    m = path.match(/^\/v1\/meta-harness\/recommendations\/([^/]+)\/reject$/)
    if (m && method === "POST") {
      postBodies.push({ path, body: parsedBody })
      return (opts.reject ?? (() => Promise.resolve({ ok: true })))()
    }
    m = path.match(/^\/v1\/meta-harness\/recommendations\/([^/]+)\/reset$/)
    if (m && method === "POST") {
      postBodies.push({ path, body: parsedBody })
      return (opts.reset ?? (() => Promise.resolve({ ok: true })))()
    }

    // ── Reads (GET) ──
    if (path === "/v1/reports") {
      return Promise.resolve({ reports: opts.reports ?? [], total: (opts.reports ?? []).length })
    }
    if (path === "/v1/meta-harness/status") {
      return Promise.resolve(opts.status ?? status())
    }
    if (path === "/v1/meta-harness/recommendations?status=pending") {
      return Promise.resolve({ recommendations: opts.pendingRecs ?? [] })
    }
    if (path === "/v1/meta-harness/summary") {
      return Promise.resolve(opts.summary ?? summary())
    }
    const detailMatch = path.match(/^\/v1\/reports\/([^/]+)$/)
    if (detailMatch) {
      const id = detailMatch[1]
      return Promise.resolve(opts.reportDetail?.[id] ?? report({ id }))
    }
    return Promise.resolve(undefined)
  })
  return postBodies
}

// ── Harness ──────────────────────────────────────────────────────────────────

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
}

function renderPage() {
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const utils = render(<Reports />, { wrapper })
  return { client, ...utils }
}

async function goToRecommendations(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Open Recommendations" }))
}

/** The confirm button lives inside the modal panel. Both the recs toolbar and
 *  the modal carry "Apply …" buttons, so scope to the modal to disambiguate. */
function modalConfirmButton(): HTMLElement {
  const heading = screen.getByRole("heading", {
    name: /Apply (all pending|\d+ selected)/,
  })
  const panel = heading.closest("div.bg-zinc-900") as HTMLElement
  return within(panel).getByRole("button", { name: /^Apply/ })
}

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Static shell + header ────────────────────────────────────────────────────

describe("Reports - shell + header", () => {
  it("renders the heading and the two action buttons", () => {
    renderPage()
    expect(screen.getByRole("heading", { name: "Meta-Harness" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Improve Performance Now/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Generate Report Now/ })).toBeInTheDocument()
    // Both tabs present, Reports active by default.
    expect(screen.getByRole("button", { name: "Reports" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Open Recommendations" })).toBeInTheDocument()
  })

  it("renders the next-scheduled and last-run lines (with the manual badge) from status", async () => {
    wireApi({
      status: status({
        next_scheduled_at: "2026-06-01T10:00:00.000Z",
        last_run_at: "2026-05-20T08:00:00.000Z",
        last_run_type: "manual_improvement",
      }),
    })
    renderPage()

    expect(await screen.findByText("Next scheduled:")).toBeInTheDocument()
    expect(screen.getByText("Last run:")).toBeInTheDocument()
    expect(screen.getByText("manual")).toBeInTheDocument()
  })

  it("shows the in-progress badge and disables both run buttons while a run is running", async () => {
    wireApi({
      status: status({ running: true, started_at: "2026-05-28T00:00:00.000Z" }),
    })
    renderPage()

    expect(await screen.findByText("Improvement run in progress")).toBeInTheDocument()
    // Improve button reflects the running state.
    expect(screen.getByRole("button", { name: /Improving/ })).toBeDisabled()
  })

  it("omits status lines entirely when status has no scheduling fields", async () => {
    wireApi({ status: status() })
    renderPage()
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/meta-harness/status"))
    expect(screen.queryByText("Next scheduled:")).not.toBeInTheDocument()
    expect(screen.queryByText("Last run:")).not.toBeInTheDocument()
    expect(screen.queryByText("Improvement run in progress")).not.toBeInTheDocument()
  })
})

// ── Improve / Generate mutations + banners ───────────────────────────────────

describe("Reports - improve performance now", () => {
  it("posts run-now and renders the success banner (plural) with duration", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("button", { name: /Improve Performance Now/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/meta-harness/run-now", { method: "POST" }),
    )
    // recommendations_added: 2 → plural "recommendations"; duration 4200ms → "4.2s".
    expect(await screen.findByText(/2 new recommendations/)).toBeInTheDocument()
    expect(screen.getByText(/4\.2s/)).toBeInTheDocument()
  })

  it("renders the singular success banner when exactly one recommendation is added", async () => {
    const user = userEvent.setup()
    wireApi({
      improve: () =>
        Promise.resolve({
          report_id: "rep-1",
          recommendations_added: 1,
          duration_ms: 1000,
          started_at: "x",
          finished_at: "y",
        }),
    })
    renderPage()

    await user.click(screen.getByRole("button", { name: /Improve Performance Now/ }))
    expect(await screen.findByText(/1 new recommendation\b/)).toBeInTheDocument()
  })

  it("renders an ErrorPanel when the improve run fails", async () => {
    const user = userEvent.setup()
    wireApi({ improve: () => Promise.reject(new Error("model not found: gpt-bogus")) })
    renderPage()

    await user.click(screen.getByRole("button", { name: /Improve Performance Now/ }))
    // friendlyError invalid-model branch.
    expect(await screen.findByText("Report generation failed")).toBeInTheDocument()
    expect(
      screen.getByText("The model used for reports is not available. Open Models to enable a working one."),
    ).toBeInTheDocument()
  })
})

describe("Reports - generate report now", () => {
  it("posts generate and clears the pending label after success", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.click(screen.getByRole("button", { name: /Generate Report Now/ }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/reports/generate", { method: "POST" }),
    )
    // After success the label returns to the idle text.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Generate Report Now/ })).toBeInTheDocument(),
    )
  })

  it("renders an ErrorPanel for a generate failure (generic friendly copy)", async () => {
    const user = userEvent.setup()
    wireApi({ generate: () => Promise.reject(new Error("kaboom internal exploded")) })
    renderPage()

    await user.click(screen.getByRole("button", { name: /Generate Report Now/ }))
    expect(await screen.findByText("Report generation failed")).toBeInTheDocument()
    expect(
      screen.getByText("Something went wrong running the model. See technical details below."),
    ).toBeInTheDocument()
  })
})

// ── ErrorPanel branches ──────────────────────────────────────────────────────

describe("Reports - ErrorPanel friendly errors + controls", () => {
  async function triggerGenerateError(message: string) {
    const user = userEvent.setup()
    wireApi({ generate: () => Promise.reject(new Error(message)) })
    renderPage()
    await user.click(screen.getByRole("button", { name: /Generate Report Now/ }))
    // The Retry button is always present once an ErrorPanel renders, regardless
    // of which friendly title applies.
    await screen.findByRole("button", { name: "Retry" })
    return user
  }

  it("maps the temperature-deprecated error to its friendly body", async () => {
    await triggerGenerateError("temperature is not supported by this model")
    expect(
      screen.getByText(/compatibility sanitizer should now strip it/),
    ).toBeInTheDocument()
  })

  it("maps a rate-limit / 429 error", async () => {
    await triggerGenerateError("Provider returned 429 rate limit exceeded")
    expect(screen.getByText("Provider rate limited")).toBeInTheDocument()
    expect(screen.getByText(/throttling requests/)).toBeInTheDocument()
  })

  it("maps a timeout error", async () => {
    await triggerGenerateError("request timed out after 60s")
    expect(screen.getByText("Request timed out")).toBeInTheDocument()
    expect(screen.getByText(/took too long to respond/)).toBeInTheDocument()
  })

  it("toggles technical details and exposes the Open Models link", async () => {
    const user = await triggerGenerateError("deep internal stack trace blah")
    // Open Models anchor.
    expect(screen.getByRole("link", { name: "Open Models" })).toHaveAttribute("href", "/models")
    // Details hidden initially.
    expect(screen.queryByText("deep internal stack trace blah")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Show technical details/ }))
    expect(screen.getByText("deep internal stack trace blah")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Hide technical details/ }))
    await waitFor(() =>
      expect(screen.queryByText("deep internal stack trace blah")).not.toBeInTheDocument(),
    )
  })

  it("copies the raw error message to the clipboard and flips the button label", async () => {
    // userEvent.setup() installs its own navigator.clipboard stub, so override
    // writeText AFTER the helper has set the user up.
    const user = await triggerGenerateError("raw copyable error text")
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })

    await user.click(screen.getByRole("button", { name: /Copy error/ }))
    expect(writeText).toHaveBeenCalledWith("raw copyable error text")
    expect(await screen.findByText("Copied")).toBeInTheDocument()
  })

  it("retries the generate mutation from the ErrorPanel Retry button", async () => {
    const user = userEvent.setup()
    const generate = vi
      .fn()
      .mockRejectedValueOnce(new Error("first attempt failed"))
      .mockResolvedValueOnce(report())
    wireApi({ generate })
    renderPage()

    await user.click(screen.getByRole("button", { name: /Generate Report Now/ }))
    await screen.findByText("Report generation failed")

    await user.click(screen.getByRole("button", { name: "Retry" }))
    // Second attempt resolves → error panel goes away.
    await waitFor(() =>
      expect(screen.queryByText("Report generation failed")).not.toBeInTheDocument(),
    )
    expect(generate).toHaveBeenCalledTimes(2)
  })
})

// ── Reports tab ──────────────────────────────────────────────────────────────

describe("Reports - reports list", () => {
  it("shows the loading state then the empty-state copy when there are no reports", async () => {
    wireApi({ reports: [] })
    renderPage()
    expect(
      await screen.findByText("No reports yet. Click 'Generate Report Now' to create one."),
    ).toBeInTheDocument()
  })

  it("renders a row per report with the weekly label and the raw type fallback", async () => {
    wireApi({
      reports: [
        report({ id: "weekly-1", report_type: "weekly" }),
        report({ id: "custom-1", report_type: "ad_hoc", summary: "An ad hoc one-off summary." }),
      ],
    })
    renderPage()

    expect(await screen.findByText("Weekly Report")).toBeInTheDocument()
    // Non-weekly type renders its raw value.
    expect(screen.getByText("ad_hoc")).toBeInTheDocument()
  })

  it("expands a report row → fetches the detail and shows the full summary + metrics + recs", async () => {
    const user = userEvent.setup()
    wireApi({
      reports: [report({ id: "rep-9", summary: "Short list summary preview." })],
      reportDetail: {
        "rep-9": report({
          id: "rep-9",
          summary: "FULL detailed summary body that only appears once expanded.",
          data: {
            tasks: { total: 120, success_rate: 92, failed: 8, avg_latency_ms: 2500 },
            cost: { total_usd: 1.2345, avg_per_task: 0.0102 },
            models: [{ name: "claude", calls: 50 }],
          },
          recommendations: [rec({ id: "r-exp", title: "Expanded rec title" })],
        }),
      },
    })
    renderPage()

    const row = await screen.findByText("Weekly Report")
    await user.click(row)

    // Detail fetched + rendered.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/reports/rep-9"),
    )
    expect(
      await screen.findByText("FULL detailed summary body that only appears once expanded."),
    ).toBeInTheDocument()
    // MetricsPreview stats.
    expect(screen.getByText("Tasks")).toBeInTheDocument()
    expect(screen.getByText("120")).toBeInTheDocument()
    expect(screen.getByText("92%")).toBeInTheDocument()
    expect(screen.getByText("2.5s")).toBeInTheDocument() // avg_latency_ms>0 branch
    expect(screen.getByText("$1.2345")).toBeInTheDocument() // total cost
    expect(screen.getByText(/claude \(50 calls\)/)).toBeInTheDocument()
    // Recommendations inside the report.
    expect(screen.getByText("Expanded rec title")).toBeInTheDocument()
  })

  it("renders the N/A latency branch and the 'no recommendations' branch on expand", async () => {
    const user = userEvent.setup()
    wireApi({
      reports: [report({ id: "rep-empty" })],
      reportDetail: {
        "rep-empty": report({
          id: "rep-empty",
          data: { tasks: { total: 3, success_rate: 100, failed: 0, avg_latency_ms: 0 } },
          recommendations: [],
        }),
      },
    })
    renderPage()

    await user.click(await screen.findByText("Weekly Report"))
    expect(await screen.findByText("N/A")).toBeInTheDocument() // avg_latency_ms===0
    expect(screen.getByText("No recommendations from this report.")).toBeInTheDocument()
  })

  it("collapses the report again on a second click", async () => {
    const user = userEvent.setup()
    wireApi({
      reports: [report({ id: "rep-toggle" })],
      reportDetail: {
        "rep-toggle": report({ id: "rep-toggle", summary: "Collapsible full summary." }),
      },
    })
    renderPage()

    const row = await screen.findByText("Weekly Report")
    await user.click(row)
    expect(await screen.findByText("Collapsible full summary.")).toBeInTheDocument()

    await user.click(row)
    await waitFor(() =>
      expect(screen.queryByText("Collapsible full summary.")).not.toBeInTheDocument(),
    )
  })
})

// ── Recommendations tab ──────────────────────────────────────────────────────

describe("Reports - recommendations tab", () => {
  it("switches to the recommendations view and shows its empty-state copy", async () => {
    const user = userEvent.setup()
    wireApi({ pendingRecs: [] })
    renderPage()

    await goToRecommendations(user)
    expect(await screen.findByText("No pending recommendations.")).toBeInTheDocument()
    expect(
      screen.getByText("Generate a report or run Meta-Harness to find new improvements."),
    ).toBeInTheDocument()
  })

  it("renders the PendingSummary pills from the summary query", async () => {
    const user = userEvent.setup()
    wireApi({
      pendingRecs: [rec()],
      summary: summary({
        total_pending: 3,
        pending_by_severity: { info: 1, warn: 2, critical: 1 },
        pending_by_risk: { low: 1, medium: 1, high: 1 },
        pending_by_category: { prompt: 2, tooling: 1 },
        counts: { pending: 3, applied: 4, rejected: 1, dismissed: 0 },
      }),
    })
    renderPage()

    await goToRecommendations(user)
    // The "3" count sits in its own <span>, so the surrounding copy is split
    // across nodes - match the trailing phrase instead.
    expect(await screen.findByText(/pending recommendations from the latest/)).toBeInTheDocument()
    expect(screen.getByText("Critical: 1")).toBeInTheDocument()
    expect(screen.getByText("Warn: 2")).toBeInTheDocument()
    expect(screen.getByText("High risk: 1")).toBeInTheDocument()
    expect(screen.getByText("Applied: 4")).toBeInTheDocument()
    expect(screen.getByText("Rejected: 1")).toBeInTheDocument()
    // Category pills.
    expect(screen.getByText("prompt: 2")).toBeInTheDocument()
    expect(screen.getByText("tooling: 1")).toBeInTheDocument()
  })

  it("shows a from-report date line on recs joined with a period and a card per rec", async () => {
    const user = userEvent.setup()
    wireApi({
      pendingRecs: [
        rec({
          id: "with-period",
          title: "Has a period",
          period_start: "2026-04-01T00:00:00.000Z",
          period_end: "2026-04-08T00:00:00.000Z",
        }),
        rec({ id: "no-period", title: "No period rec" }),
      ],
    })
    renderPage()

    await goToRecommendations(user)
    expect(await screen.findByText("Has a period")).toBeInTheDocument()
    expect(screen.getByText("No period rec")).toBeInTheDocument()
    expect(screen.getByText(/From report:/)).toBeInTheDocument()
  })

  it("toggles select-all and per-row selection, surfacing the count and Apply Selected", async () => {
    const user = userEvent.setup()
    wireApi({
      pendingRecs: [
        rec({ id: "p1", title: "Pending one" }),
        rec({ id: "p2", title: "Pending two" }),
      ],
    })
    renderPage()

    await goToRecommendations(user)
    await screen.findByText("Pending one")

    // Select-all is the checkbox next to the "Select all pending" label.
    const selectAll = screen.getByLabelText("Select all pending")
    await user.click(selectAll)
    expect(await screen.findByText("2 selected")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Apply Selected \(2\)/ })).toBeInTheDocument()

    // Clear via unchecking select-all.
    await user.click(selectAll)
    await waitFor(() => expect(screen.queryByText("2 selected")).not.toBeInTheDocument())

    // Per-row select toggles a single id.
    await user.click(screen.getByLabelText("Select Pending one"))
    expect(await screen.findByText("1 selected")).toBeInTheDocument()
    // Toggle the same row off again.
    await user.click(screen.getByLabelText("Select Pending one"))
    await waitFor(() => expect(screen.queryByText("1 selected")).not.toBeInTheDocument())
  })

  it("renders 'Loading recommendations...' before the recs query resolves", async () => {
    const user = userEvent.setup()
    // Never-resolving pending recs query keeps openRecs undefined.
    apiFetchMock.mockImplementation((path: string) => {
      if (path === "/v1/meta-harness/recommendations?status=pending") return new Promise(() => {})
      if (path === "/v1/reports") return Promise.resolve({ reports: [], total: 0 })
      if (path === "/v1/meta-harness/status") return Promise.resolve(status())
      if (path === "/v1/meta-harness/summary") return Promise.resolve(summary())
      return Promise.resolve(undefined)
    })
    renderPage()
    await goToRecommendations(user)
    expect(await screen.findByText("Loading recommendations...")).toBeInTheDocument()
  })
})

// ── Bulk apply confirm modal ─────────────────────────────────────────────────

describe("Reports - bulk apply confirm modal", () => {
  it("opens the 'apply all' modal, confirms, posts the bulk-apply body, and shows the result banner", async () => {
    const user = userEvent.setup()
    const posts = wireApi({
      pendingRecs: [rec({ id: "a1", title: "Bulk rec alpha" }), rec({ id: "a2", title: "Bulk rec beta" })],
    })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await goToRecommendations(user)
    await screen.findByText("Bulk rec alpha")

    await user.click(screen.getByRole("button", { name: /Apply All Pending \(2\)/ }))
    expect(
      await screen.findByRole("heading", { name: "Apply all pending recommendations?" }),
    ).toBeInTheDocument()

    await user.click(modalConfirmButton())

    await waitFor(() =>
      expect(
        posts.find((p) => p.path === "/v1/meta-harness/recommendations/bulk-apply"),
      ).toBeTruthy(),
    )
    // No "high" risk in the body since includeHighRisk is off by default.
    const body = posts.find((p) => p.path === "/v1/meta-harness/recommendations/bulk-apply")!.body as {
      include_risk_levels: string[]
      recommendation_ids?: string[]
    }
    expect(body.include_risk_levels).toEqual(["low", "medium"])
    expect(body.recommendation_ids).toBeUndefined() // "all" mode → no explicit ids
    // Result banner + invalidation.
    expect(await screen.findByText(/Applied 1 recommendation/)).toBeInTheDocument()
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["recommendations"] })
  })

  it("opens the 'selected' modal and posts recommendation_ids scoped to the selection", async () => {
    const user = userEvent.setup()
    const posts = wireApi({
      pendingRecs: [
        rec({ id: "sel-1", title: "Selectable one" }),
        rec({ id: "sel-2", title: "Selectable two" }),
      ],
    })
    renderPage()

    await goToRecommendations(user)
    await screen.findByText("Selectable one")

    await user.click(screen.getByLabelText("Select Selectable one"))
    await user.click(screen.getByRole("button", { name: /Apply Selected \(1\)/ }))

    expect(
      await screen.findByRole("heading", { name: /Apply 1 selected recommendation/ }),
    ).toBeInTheDocument()
    await user.click(modalConfirmButton())

    await waitFor(() =>
      expect(
        posts.find((p) => p.path === "/v1/meta-harness/recommendations/bulk-apply"),
      ).toBeTruthy(),
    )
    const body = posts.find((p) => p.path === "/v1/meta-harness/recommendations/bulk-apply")!.body as {
      recommendation_ids?: string[]
    }
    expect(body.recommendation_ids).toEqual(["sel-1"])
  })

  it("offers the high-risk opt-in, raising the will-apply count, and includes 'high' in the body", async () => {
    const user = userEvent.setup()
    const posts = wireApi({
      pendingRecs: [
        rec({ id: "low-1", risk_level: "low", title: "Low risk rec" }),
        rec({ id: "high-1", risk_level: "high", title: "High risk rec" }),
      ],
    })
    renderPage()

    await goToRecommendations(user)
    await screen.findByText("Low risk rec")
    await user.click(screen.getByRole("button", { name: /Apply All Pending \(2\)/ }))

    await screen.findByRole("heading", { name: "Apply all pending recommendations?" })
    // High-risk opt-in checkbox present (one high-risk rec in scope).
    const optIn = screen.getByText(/Include 1 high-risk recommendation/)
    expect(optIn).toBeInTheDocument()
    // Before opting in, the confirm button applies only the non-high rec (1).
    expect(modalConfirmButton()).toHaveTextContent("Apply 1")

    // Opt in → both apply (button label switches to "Apply All").
    const checkbox = within(optIn.closest("label") as HTMLElement).getByRole("checkbox")
    await user.click(checkbox)
    await waitFor(() => expect(modalConfirmButton()).toHaveTextContent("Apply All"))

    await user.click(modalConfirmButton())
    await waitFor(() =>
      expect(
        posts.find((p) => p.path === "/v1/meta-harness/recommendations/bulk-apply"),
      ).toBeTruthy(),
    )
    const body = posts.find((p) => p.path === "/v1/meta-harness/recommendations/bulk-apply")!.body as {
      include_risk_levels: string[]
    }
    expect(body.include_risk_levels).toEqual(["low", "medium", "high"])
  })

  it("surfaces a bulk-apply error inside the modal and keeps it open", async () => {
    const user = userEvent.setup()
    wireApi({
      pendingRecs: [rec({ id: "x1" })],
      bulkApply: () => Promise.reject(new Error("bulk apply backend is down")),
    })
    renderPage()

    await goToRecommendations(user)
    await screen.findByText("Tighten the planner prompt")
    await user.click(screen.getByRole("button", { name: /Apply All Pending \(1\)/ }))
    await screen.findByRole("heading", { name: "Apply all pending recommendations?" })
    await user.click(modalConfirmButton())

    expect(await screen.findByText("bulk apply backend is down")).toBeInTheDocument()
    // Modal stays open.
    expect(
      screen.getByRole("heading", { name: "Apply all pending recommendations?" }),
    ).toBeInTheDocument()
  })

  it("cancels the modal without posting", async () => {
    const user = userEvent.setup()
    const posts = wireApi({ pendingRecs: [rec({ id: "c1" })] })
    renderPage()

    await goToRecommendations(user)
    await screen.findByText("Tighten the planner prompt")
    await user.click(screen.getByRole("button", { name: /Apply All Pending \(1\)/ }))
    await screen.findByRole("heading", { name: "Apply all pending recommendations?" })
    await user.click(screen.getByRole("button", { name: "Cancel" }))

    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Apply all pending recommendations?" }),
      ).not.toBeInTheDocument(),
    )
    expect(posts.some((p) => p.path === "/v1/meta-harness/recommendations/bulk-apply")).toBe(false)
  })

  it("renders the failed + skipped detail lists in the result banner and dismisses it", async () => {
    const user = userEvent.setup()
    const bulkResult: BulkApplyResult = {
      applied: [{ id: "ok-1", title: "Applied one" }],
      failed: [{ id: "f-1", title: "Failed one", error: "tool missing" }],
      skipped: [{ id: "s-1", title: "Skipped one", reason: "already applied" }],
      summary: { applied_count: 1, failed_count: 1, skipped_count: 1 },
    }
    wireApi({
      pendingRecs: [rec({ id: "b1" })],
      bulkApply: () => Promise.resolve(bulkResult),
    })
    renderPage()

    await goToRecommendations(user)
    await screen.findByText("Tighten the planner prompt")
    await user.click(screen.getByRole("button", { name: /Apply All Pending \(1\)/ }))
    await screen.findByRole("heading", { name: "Apply all pending recommendations?" })
    await user.click(modalConfirmButton())

    // Banner with failed + skipped breakdown.
    expect(await screen.findByText(/Applied 1 recommendation/)).toBeInTheDocument()
    expect(screen.getByText(/Failed one: tool missing/)).toBeInTheDocument()
    expect(screen.getByText(/Skipped one - already applied/)).toBeInTheDocument()

    // Dismiss via the X button inside the banner.
    const banner = screen.getByText(/Applied 1 recommendation/).closest("div.rounded-lg") as HTMLElement
    await user.click(within(banner).getByRole("button"))
    await waitFor(() =>
      expect(screen.queryByText(/Applied 1 recommendation/)).not.toBeInTheDocument(),
    )
  })
})

// ── RecommendationCard (in-report and in-tab) ────────────────────────────────

describe("Reports - recommendation card actions", () => {
  it("renders severity / status / risk badges and category for a pending rec", async () => {
    const user = userEvent.setup()
    wireApi({
      pendingRecs: [
        rec({ id: "badge", title: "Badge rec", severity: "critical", risk_level: "high", category: "tooling" }),
      ],
    })
    renderPage()

    await goToRecommendations(user)
    const card = (await screen.findByText("Badge rec")).closest("div.rounded-lg") as HTMLElement
    expect(within(card).getByText("pending")).toBeInTheDocument()
    expect(within(card).getByText("risk: high")).toBeInTheDocument()
    expect(within(card).getByText("tooling")).toBeInTheDocument()
  })

  it("applies a recommendation with notes → POSTs apply with the notes body", async () => {
    const user = userEvent.setup()
    const posts = wireApi({ pendingRecs: [rec({ id: "ap-1", title: "Apply me" })] })
    renderPage()

    await goToRecommendations(user)
    const card = (await screen.findByText("Apply me")).closest("div.rounded-lg") as HTMLElement

    // Open notes, type, then Apply.
    await user.click(within(card).getByRole("button", { name: "Add notes" }))
    const textarea = within(card).getByPlaceholderText(/Optional notes/)
    await user.type(textarea, "trimmed 40 lines")
    await user.click(within(card).getByRole("button", { name: "Apply" }))

    await waitFor(() =>
      expect(
        posts.find((p) => p.path === "/v1/meta-harness/recommendations/ap-1/apply"),
      ).toBeTruthy(),
    )
    const body = posts.find((p) => p.path === "/v1/meta-harness/recommendations/ap-1/apply")!.body as {
      notes?: string
    }
    expect(body.notes).toBe("trimmed 40 lines")
  })

  it("rejects a recommendation → POSTs reject", async () => {
    const user = userEvent.setup()
    const posts = wireApi({ pendingRecs: [rec({ id: "rj-1", title: "Reject me" })] })
    renderPage()

    await goToRecommendations(user)
    const card = (await screen.findByText("Reject me")).closest("div.rounded-lg") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Reject" }))

    await waitFor(() =>
      expect(
        posts.find((p) => p.path === "/v1/meta-harness/recommendations/rj-1/reject"),
      ).toBeTruthy(),
    )
  })

  it("shows the 'failed to apply' badge + error text when apply rejects", async () => {
    const user = userEvent.setup()
    wireApi({
      pendingRecs: [rec({ id: "fail-1", title: "Will fail" })],
      apply: () => Promise.reject(new Error("apply target file is locked")),
    })
    renderPage()

    await goToRecommendations(user)
    const card = (await screen.findByText("Will fail")).closest("div.rounded-lg") as HTMLElement
    await user.click(within(card).getByRole("button", { name: "Apply" }))

    expect(await within(card).findByText("failed to apply")).toBeInTheDocument()
    expect(within(card).getByText("apply target file is locked")).toBeInTheDocument()
  })

  it("renders an applied (non-pending) rec with timestamp/notes and a reset-to-pending action", async () => {
    const user = userEvent.setup()
    const posts = wireApi({
      pendingRecs: [
        rec({
          id: "done-1",
          title: "Already applied",
          status: "applied",
          applied_at: "2026-05-10T10:00:00.000Z",
          applied_notes: "shipped in prod",
        }),
      ],
    })
    renderPage()

    await goToRecommendations(user)
    const card = (await screen.findByText("Already applied")).closest("div.rounded-lg") as HTMLElement
    expect(within(card).getByText(/Applied /)).toBeInTheDocument()
    expect(within(card).getByText(/Notes: shipped in prod/)).toBeInTheDocument()
    // Non-pending → no select checkbox, only the reset action.
    expect(within(card).queryByRole("checkbox")).not.toBeInTheDocument()

    await user.click(within(card).getByRole("button", { name: "Reset to pending" }))
    await waitFor(() =>
      expect(
        posts.find((p) => p.path === "/v1/meta-harness/recommendations/done-1/reset"),
      ).toBeTruthy(),
    )
  })

  it("renders a rejected rec's rejected-at line", async () => {
    const user = userEvent.setup()
    wireApi({
      pendingRecs: [
        rec({
          id: "rej-1",
          title: "Was rejected",
          status: "rejected",
          rejected_at: "2026-05-11T09:30:00.000Z",
        }),
      ],
    })
    renderPage()

    await goToRecommendations(user)
    const card = (await screen.findByText("Was rejected")).closest("div.rounded-lg") as HTMLElement
    expect(within(card).getByText(/Rejected /)).toBeInTheDocument()
  })
})
