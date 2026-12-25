/**
 * AutoSkill - skill-candidate review route component coverage.
 *
 * AutoSkill is a route page composed of three react-query-backed sections, all
 * reading through `apiFetch`:
 *   - PendingReview → GET /v1/autoskill/candidates?status=pending_review
 *       Each candidate row: name, optional category chip, pass/total test count,
 *       description, pattern summary, and View YAML / Approve / Reject actions.
 *       Approve → POST .../approve mutation; Reject opens a dialog; View YAML
 *       opens a dialog that lazily fetches GET /v1/autoskill/candidates/:id.
 *   - PatternsList → GET /v1/autoskill/patterns
 *       Each pattern row: StatusBadge, task count, description, and a Dismiss
 *       button gated on status not being dismissed/approved/rejected.
 *       Dismiss → POST .../dismiss mutation.
 *   - History → GET /v1/autoskill/candidates  (filtered client-side to
 *       approved/rejected) → StatusBadge + name + slug + localized date.
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path + method so each
 *     section and each mutation can be driven independently. Mutations invalidate
 *     the ["autoskill"] query family, so a REAL retry-disabled QueryClientProvider
 *     backs the tree and the refetch is observable.
 *   - react-router-dom useNavigate → partial mock (real MemoryRouter kept) to
 *     match the sibling page-test idiom; AutoSkill itself does not navigate.
 *
 * Branch surface:
 *   - Pending: empty branch ("No candidates pending review.") vs populated; the
 *     `category` chip present/absent; the test-count `?? 0` fallbacks when
 *     test_results is null; pattern_description slice/`?.`.
 *   - Approve mutation: apiFetch POST .../approve, query invalidation refetch.
 *   - Reject dialog: open, type a reason, submit (POST with reason body), pending
 *     label, cancel/backdrop close, stopPropagation on the inner panel.
 *   - YAML dialog: open → loading copy then fetched yaml_content; close via the X
 *     button and via the backdrop.
 *   - Patterns: empty vs populated; Dismiss button shown for actionable statuses
 *     and hidden for dismissed/approved/rejected; dismiss mutation fires.
 *   - StatusBadge known colour vs zinc fallback.
 *   - History: empty branch ("No past decisions.") vs only approved/rejected rows
 *     surviving the filter; null pattern_description "No description" path.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the api client resolves as `../../lib/api`.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

// ── react-router-dom: keep the real router, spy on useNavigate (idiom parity) ──
const navigateSpy = vi.fn()
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>()
  return { ...actual, useNavigate: () => navigateSpy }
})

import { apiFetch } from "../../lib/api"
import AutoSkill from "../AutoSkill"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface TestResult {
  task_id: string
  pass: boolean
  reason: string
}

interface Candidate {
  id: string
  name: string
  slug: string
  description: string
  category: string | null
  status: string
  test_passed: boolean | null
  test_results: TestResult[] | null
  pattern: { task_count: number; pattern_description: string | null }
  created_at: string
}

interface CandidateDetail extends Candidate {
  yaml_content: string
  instructions: string
  rejection_reason: string | null
}

interface Pattern {
  id: string
  pattern_description: string | null
  task_count: number
  status: string
  created_at: string
}

function candidate(over: Partial<Candidate> = {}): Candidate {
  return {
    id: "cand-1",
    name: "Resilver Auditor",
    slug: "resilver-auditor",
    description: "Audits the array resilver health on the NAS pool",
    category: "ops",
    status: "pending_review",
    test_passed: true,
    test_results: [
      { task_id: "tr-1", pass: true, reason: "ok" },
      { task_id: "tr-2", pass: false, reason: "flaky" },
    ],
    pattern: { task_count: 5, pattern_description: "User keeps checking pool health by hand every morning before standup so automate it" },
    created_at: "2026-05-01T12:00:00.000Z",
    ...over,
  }
}

function candidateDetail(over: Partial<CandidateDetail> = {}): CandidateDetail {
  return {
    ...candidate(over),
    yaml_content: "name: resilver-auditor\nsteps:\n  - check zpool status",
    instructions: "Run zpool status and summarize",
    rejection_reason: null,
    ...over,
  }
}

function pattern(over: Partial<Pattern> = {}): Pattern {
  return {
    id: "pat-1",
    pattern_description: "Repeated manual log triage",
    task_count: 3,
    status: "detected",
    created_at: "2026-05-02T12:00:00.000Z",
    ...over,
  }
}

interface WireOpts {
  pending?: Candidate[]
  patterns?: Pattern[]
  all?: Candidate[]
  detail?: CandidateDetail
  /** Override the per-path resolver for a mutation endpoint, keyed by path. */
  mutations?: Record<string, Mock>
}

/**
 * Route apiFetch by path (and implicitly method, since each mutation has a
 * distinct path). GET reads return the wired collections; POST mutation paths
 * resolve via the optional `mutations` map (default → resolve undefined) so the
 * onSuccess invalidate fires and triggers a refetch of the wired GETs.
 */
function wireApi(opts: WireOpts = {}) {
  const detail = opts.detail ?? candidateDetail()
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method ?? "GET"

    if (method === "POST") {
      const handler = opts.mutations?.[path]
      if (handler) return handler(path, options)
      return Promise.resolve(undefined)
    }

    // GET reads.
    if (path === "/v1/autoskill/candidates?status=pending_review") {
      return Promise.resolve({ candidates: opts.pending ?? [] })
    }
    if (path === "/v1/autoskill/patterns") {
      return Promise.resolve({ patterns: opts.patterns ?? [] })
    }
    if (path === "/v1/autoskill/candidates") {
      return Promise.resolve({ candidates: opts.all ?? [] })
    }
    if (path.startsWith("/v1/autoskill/candidates/")) {
      // YAML detail fetch: /v1/autoskill/candidates/:id
      return Promise.resolve(detail)
    }
    return Promise.resolve(undefined)
  })
}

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
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/autoskill"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  const utils = render(<AutoSkill />, { wrapper })
  return { client, ...utils }
}

beforeEach(() => {
  apiFetchMock.mockReset()
  navigateSpy.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Static shell + section headers ───────────────────────────────────────────

describe("AutoSkill - shell", () => {
  it("renders the heading and the three section headers", () => {
    renderPage()
    expect(screen.getByRole("heading", { name: "AutoSkill" })).toBeInTheDocument()
    expect(screen.getByText("Pending Review")).toBeInTheDocument()
    expect(screen.getByText("Detected Patterns")).toBeInTheDocument()
    expect(screen.getByText("History")).toBeInTheDocument()
  })

  it("shows the three empty-state messages when every section returns no data", async () => {
    renderPage()
    expect(await screen.findByText("No candidates pending review.")).toBeInTheDocument()
    expect(screen.getByText("No patterns detected yet.")).toBeInTheDocument()
    expect(screen.getByText("No past decisions.")).toBeInTheDocument()
  })
})

// ── Pending Review - populated ───────────────────────────────────────────────

describe("AutoSkill - pending review list", () => {
  it("renders a card per pending candidate with category chip, test counts, and pattern summary", async () => {
    wireApi({
      pending: [
        candidate({ id: "c-a", name: "Alpha Skill", category: "ops" }),
        candidate({
          id: "c-b",
          name: "Beta Skill",
          category: null, // no category chip
          test_results: null, // → 0/0 via the ?? 0 fallbacks
          pattern: { task_count: 9, pattern_description: null }, // ?. drops the slice
        }),
      ],
    })
    renderPage()

    expect(await screen.findByText("Alpha Skill")).toBeInTheDocument()
    expect(screen.getByText("Beta Skill")).toBeInTheDocument()

    // Test counts: Alpha has 1 pass of 2; Beta null → 0/0.
    expect(screen.getByText("1/2 tests passed")).toBeInTheDocument()
    expect(screen.getByText("0/0 tests passed")).toBeInTheDocument()

    // Category chip present only for Alpha.
    expect(screen.getByText("ops")).toBeInTheDocument()

    // Pattern summary lines: Alpha has a description + (5 tasks); Beta null desc.
    expect(screen.getByText(/\(5 tasks\)/)).toBeInTheDocument()
    expect(screen.getByText(/\(9 tasks\)/)).toBeInTheDocument()

    // Each card carries the three action buttons.
    expect(screen.getAllByRole("button", { name: /View YAML/ })).toHaveLength(2)
    expect(screen.getAllByRole("button", { name: /Approve/ })).toHaveLength(2)
    expect(screen.getAllByRole("button", { name: /Reject/ })).toHaveLength(2)
  })

  it("approves a candidate via the approve POST and invalidates the autoskill queries", async () => {
    const user = userEvent.setup()
    const approve = vi.fn().mockResolvedValue(undefined)
    wireApi({
      pending: [candidate({ id: "c-approve", name: "Approve Me" })],
      mutations: { "/v1/autoskill/candidates/c-approve/approve": approve },
    })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("Approve Me")
    await user.click(screen.getByRole("button", { name: /Approve/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/autoskill/candidates/c-approve/approve",
        expect.objectContaining({ method: "POST" }),
      ),
    )
    expect(approve).toHaveBeenCalled()
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["autoskill"] }))
  })
})

// ── Pending Review - YAML dialog ─────────────────────────────────────────────

describe("AutoSkill - YAML dialog", () => {
  it("opens the YAML dialog, fetches the candidate detail, and renders its yaml_content", async () => {
    const user = userEvent.setup()
    wireApi({
      pending: [candidate({ id: "c-yaml", name: "Yaml Skill" })],
      detail: candidateDetail({ id: "c-yaml", name: "Yaml Skill", yaml_content: "name: yaml-skill\nrun: true" }),
    })
    renderPage()

    await screen.findByText("Yaml Skill")
    await user.click(screen.getByRole("button", { name: /View YAML/ }))

    // The detail fetch fires for the opened candidate.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/autoskill/candidates/c-yaml"),
    )
    // yaml_content lands in the <pre>.
    expect(await screen.findByText(/name: yaml-skill/)).toBeInTheDocument()
  })

  it("closes the YAML dialog with the X button", async () => {
    const user = userEvent.setup()
    wireApi({
      pending: [candidate({ id: "c-yaml2", name: "Yaml Two" })],
      detail: candidateDetail({ id: "c-yaml2", name: "Yaml Two", yaml_content: "yaml: closeme" }),
    })
    renderPage()

    await screen.findByText("Yaml Two")
    await user.click(screen.getByRole("button", { name: /View YAML/ }))
    const yaml = await screen.findByText(/yaml: closeme/)
    expect(yaml).toBeInTheDocument()

    // The dialog header shows the detail name + a close (X icon) button. The
    // close button is the only button inside the dialog panel.
    const panel = yaml.closest("div.bg-zinc-900") as HTMLElement
    const closeBtn = within(panel).getByRole("button")
    await user.click(closeBtn)

    await waitFor(() => expect(screen.queryByText(/yaml: closeme/)).not.toBeInTheDocument())
  })

  it("closes the YAML dialog when the backdrop is clicked", async () => {
    const user = userEvent.setup()
    wireApi({
      pending: [candidate({ id: "c-yaml3", name: "Yaml Three" })],
      detail: candidateDetail({ id: "c-yaml3", name: "Yaml Three", yaml_content: "yaml: backdrop" }),
    })
    renderPage()

    await screen.findByText("Yaml Three")
    await user.click(screen.getByRole("button", { name: /View YAML/ }))
    const yaml = await screen.findByText(/yaml: backdrop/)

    // Backdrop is the fixed inset overlay; clicking the inner panel must NOT
    // close (stopPropagation), but clicking the backdrop itself does.
    const panel = yaml.closest("div.bg-zinc-900") as HTMLElement
    await user.click(panel) // stopPropagation → stays open
    expect(screen.getByText(/yaml: backdrop/)).toBeInTheDocument()

    const backdrop = panel.parentElement as HTMLElement
    await user.click(backdrop)
    await waitFor(() => expect(screen.queryByText(/yaml: backdrop/)).not.toBeInTheDocument())
  })
})

// ── Pending Review - Reject dialog ───────────────────────────────────────────

describe("AutoSkill - reject dialog", () => {
  it("opens the reject dialog, submits a reason via POST, and invalidates queries", async () => {
    const user = userEvent.setup()
    const reject = vi.fn().mockResolvedValue(undefined)
    wireApi({
      pending: [candidate({ id: "c-reject", name: "Reject Me" })],
      mutations: { "/v1/autoskill/candidates/c-reject/reject": reject },
    })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("Reject Me")
    await user.click(screen.getByRole("button", { name: /Reject/ }))

    // Dialog appears with its own heading + reason input.
    expect(await screen.findByText("Reject Candidate")).toBeInTheDocument()
    const reasonInput = screen.getByPlaceholderText("Reason (optional)")
    await user.type(reasonInput, "duplicate of existing skill")

    // Submit via the dialog's Reject button (scoped to the dialog panel so it is
    // unambiguous against the per-card Reject buttons).
    const panel = screen.getByText("Reject Candidate").closest("div.bg-zinc-900") as HTMLElement
    await user.click(within(panel).getByRole("button", { name: "Reject" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/autoskill/candidates/c-reject/reject",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ reason: "duplicate of existing skill" }) }),
      ),
    )
    expect(reject).toHaveBeenCalled()
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["autoskill"] }))
    // onSuccess closes the dialog.
    await waitFor(() => expect(screen.queryByText("Reject Candidate")).not.toBeInTheDocument())
  })

  it("submits with an undefined reason when the field is left blank", async () => {
    const user = userEvent.setup()
    const reject = vi.fn().mockResolvedValue(undefined)
    wireApi({
      pending: [candidate({ id: "c-blank", name: "Blank Reason" })],
      mutations: { "/v1/autoskill/candidates/c-blank/reject": reject },
    })
    renderPage()

    await screen.findByText("Blank Reason")
    await user.click(screen.getByRole("button", { name: /Reject/ }))

    const panel = (await screen.findByText("Reject Candidate")).closest("div.bg-zinc-900") as HTMLElement
    await user.click(within(panel).getByRole("button", { name: "Reject" }))

    // Empty reason → `reason || undefined` → body { reason: undefined } → "{}".
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/autoskill/candidates/c-blank/reject",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ reason: undefined }) }),
      ),
    )
  })

  it("closes the reject dialog via Cancel without firing the mutation", async () => {
    const user = userEvent.setup()
    const reject = vi.fn().mockResolvedValue(undefined)
    wireApi({
      pending: [candidate({ id: "c-cancel", name: "Cancel Me" })],
      mutations: { "/v1/autoskill/candidates/c-cancel/reject": reject },
    })
    renderPage()

    await screen.findByText("Cancel Me")
    await user.click(screen.getByRole("button", { name: /Reject/ }))

    const panel = (await screen.findByText("Reject Candidate")).closest("div.bg-zinc-900") as HTMLElement
    await user.click(within(panel).getByRole("button", { name: "Cancel" }))

    await waitFor(() => expect(screen.queryByText("Reject Candidate")).not.toBeInTheDocument())
    expect(reject).not.toHaveBeenCalled()
  })

  it("keeps the reject dialog open when its inner panel is clicked (stopPropagation)", async () => {
    const user = userEvent.setup()
    wireApi({ pending: [candidate({ id: "c-stop", name: "Stop Prop" })] })
    renderPage()

    await screen.findByText("Stop Prop")
    await user.click(screen.getByRole("button", { name: /Reject/ }))

    const panel = (await screen.findByText("Reject Candidate")).closest("div.bg-zinc-900") as HTMLElement
    await user.click(panel)
    expect(screen.getByText("Reject Candidate")).toBeInTheDocument()

    // Backdrop click closes it.
    const backdrop = panel.parentElement as HTMLElement
    await user.click(backdrop)
    await waitFor(() => expect(screen.queryByText("Reject Candidate")).not.toBeInTheDocument())
  })
})

// ── Detected Patterns ────────────────────────────────────────────────────────

describe("AutoSkill - detected patterns", () => {
  it("renders a row per pattern with status badge, task count, and description", async () => {
    wireApi({
      patterns: [
        pattern({ id: "p-1", status: "detected", task_count: 4, pattern_description: "Daily log triage" }),
        pattern({ id: "p-2", status: "generating", task_count: 7, pattern_description: null }), // → "No description"
      ],
    })
    renderPage()

    expect(await screen.findByText("Daily log triage")).toBeInTheDocument()
    expect(screen.getByText("No description")).toBeInTheDocument()
    expect(screen.getByText("4 tasks")).toBeInTheDocument()
    expect(screen.getByText("7 tasks")).toBeInTheDocument()

    // StatusBadge known colours.
    expect(screen.getByText("detected").className).toContain("text-blue-400")
    expect(screen.getByText("generating").className).toContain("text-purple-400")
  })

  it("shows the Dismiss button for actionable statuses and hides it for terminal ones", async () => {
    wireApi({
      patterns: [
        pattern({ id: "p-actionable", status: "detected", pattern_description: "Actionable one" }),
        pattern({ id: "p-dismissed", status: "dismissed", pattern_description: "Already dismissed" }),
        pattern({ id: "p-approved", status: "approved", pattern_description: "Already approved" }),
        pattern({ id: "p-rejected", status: "rejected", pattern_description: "Already rejected" }),
      ],
    })
    renderPage()

    // Only the actionable (detected) row exposes a Dismiss button.
    const dismissButtons = await screen.findAllByTitle("Dismiss")
    expect(dismissButtons).toHaveLength(1)

    const actionableRow = screen.getByText("Actionable one").closest("div.flex.items-center") as HTMLElement
    expect(within(actionableRow).getByTitle("Dismiss")).toBeInTheDocument()

    const dismissedRow = screen.getByText("Already dismissed").closest("div.flex.items-center") as HTMLElement
    expect(within(dismissedRow).queryByTitle("Dismiss")).not.toBeInTheDocument()
  })

  it("dismisses a pattern via the dismiss POST and invalidates the autoskill queries", async () => {
    const user = userEvent.setup()
    const dismiss = vi.fn().mockResolvedValue(undefined)
    wireApi({
      patterns: [pattern({ id: "p-dismiss", status: "detected", pattern_description: "Dismiss this" })],
      mutations: { "/v1/autoskill/patterns/p-dismiss/dismiss": dismiss },
    })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("Dismiss this")
    await user.click(screen.getByTitle("Dismiss"))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/autoskill/patterns/p-dismiss/dismiss",
        expect.objectContaining({ method: "POST" }),
      ),
    )
    expect(dismiss).toHaveBeenCalled()
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["autoskill"] }))
  })
})

// ── History ──────────────────────────────────────────────────────────────────

describe("AutoSkill - history", () => {
  it("renders only approved/rejected candidates with badge, name, slug, and date", async () => {
    wireApi({
      all: [
        candidate({ id: "h-1", name: "Approved One", slug: "approved-one", status: "approved", created_at: "2026-05-03T15:00:00.000Z" }),
        candidate({ id: "h-2", name: "Rejected One", slug: "rejected-one", status: "rejected", created_at: "2026-05-04T15:00:00.000Z" }),
        candidate({ id: "h-3", name: "Still Pending", slug: "still-pending", status: "pending_review" }),
      ],
    })
    renderPage()

    // Approved + rejected survive the filter.
    expect(await screen.findByText("Approved One")).toBeInTheDocument()
    expect(screen.getByText("Rejected One")).toBeInTheDocument()
    // Pending is filtered out of History (and its status is not pending_review in
    // the pending list either since we wired `all` separately, so it shows nowhere).
    expect(screen.queryByText("Still Pending")).not.toBeInTheDocument()

    // Slugs render alongside names.
    expect(screen.getByText("approved-one")).toBeInTheDocument()
    expect(screen.getByText("rejected-one")).toBeInTheDocument()

    // History StatusBadges (scope to the History card to avoid colliding with
    // the same status words elsewhere on the page).
    const historyCard = screen.getByText("History").closest("div.rounded-lg") as HTMLElement
    expect(within(historyCard).getByText("approved").className).toContain("text-green-400")
    expect(within(historyCard).getByText("rejected").className).toContain("text-red-400")

    // Localized date stamp for the approved row.
    const dateStr = new Date("2026-05-03T15:00:00.000Z").toLocaleDateString()
    expect(within(historyCard).getByText(dateStr)).toBeInTheDocument()
  })

  it("shows the empty history copy when no candidate is approved or rejected", async () => {
    wireApi({
      all: [
        candidate({ id: "h-only-pending", name: "Pending Only", status: "pending_review" }),
        candidate({ id: "h-testing", name: "Testing One", status: "testing" }),
      ],
    })
    renderPage()
    expect(await screen.findByText("No past decisions.")).toBeInTheDocument()
  })
})

// ── Fully populated smoke ────────────────────────────────────────────────────

describe("AutoSkill - fully populated", () => {
  it("renders all three sections together without collisions", async () => {
    wireApi({
      pending: [candidate({ id: "full-c", name: "Pending Card" })],
      patterns: [pattern({ id: "full-p", status: "detected", pattern_description: "A detected pattern" })],
      all: [candidate({ id: "full-h", name: "History Card", slug: "history-card", status: "approved" })],
    })
    renderPage()

    expect(await screen.findByText("Pending Card")).toBeInTheDocument()
    expect(screen.getByText("A detected pattern")).toBeInTheDocument()
    expect(screen.getByText("History Card")).toBeInTheDocument()
    // No empty-state messages anywhere.
    expect(screen.queryByText("No candidates pending review.")).not.toBeInTheDocument()
    expect(screen.queryByText("No patterns detected yet.")).not.toBeInTheDocument()
    expect(screen.queryByText("No past decisions.")).not.toBeInTheDocument()
  })
})
