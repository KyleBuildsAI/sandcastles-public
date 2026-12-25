/**
 * PlanCard - Phase 3 (Approve) plan view (§A.5).
 *
 * The component's only I/O seam is `apiFetch` from "../../lib/api"; everything
 * else is local React state, lucide-react icons (rendered for free), and DOM.
 * We mock apiFetch and render directly - no router / react-query / fetch
 * wrapper is needed. We drive every meaningful branch:
 *
 *   Rendering:
 *     - header summary + "pending approval" eyebrow + FileText icon
 *     - low-confidence badge when best_effort_low_confidence is truthy / absent
 *     - cost bracket formatting via Number(...).toFixed(4) for numeric and
 *       string-typed estimates
 *     - duration bracket (min/max seconds)
 *     - steps list: 1-based numbering, agent_type chip, the depends_on suffix
 *       only when depends_on is non-empty
 *     - external resources block: shown for domains-only, tools-only, both;
 *       hidden when neither is present (and when the keys are absent entirely)
 *     - sensitive operations block: shown with tier/category/operation rows
 *       when present; hidden when the list is empty
 *     - output_format line
 *
 *   Interaction (each respond() action → POST body + onResolved newPhase):
 *     - Approve  → action "approved",  newPhase "execute", button label flips
 *     - Reject   → action "rejected",  newPhase "cancelled"
 *     - Restart  → action "restarted", newPhase "intake"
 *     - Edit     → opens the edit panel (footer hidden); textarea typing;
 *       Submit edits is disabled until non-whitespace text is present; submit
 *       POSTs action "edited" with the edits payload → newPhase "plan"
 *     - Cancel in the edit panel closes it and clears the draft
 *     - in-flight submit disables every action and ignores re-entrant clicks
 *     - a failed POST surfaces the error banner, clears `submitting`
 *       (buttons usable again), and leaves onResolved uncalled; a non-Error
 *       rejection shows the literal "Failed"
 *     - default focus lands on the Approve button on mount
 *
 * Vitest + @testing-library/react in jsdom (per vitest.config.ts).
 * Extensionless import to match the project idiom.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

// ── apiFetch mock (the component's only module dependency) ───────────────────
// PlanCard.tsx imports "../../lib/api" from src/components/lifecycle/, which
// resolves to src/lib/api. From this test file (one level deeper, in
// __tests__/) the same module is "../../../lib/api"; vitest matches the mock by
// resolved path, so we mock that spelling.
vi.mock("../../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../../lib/api"
import PlanCard from "../PlanCard"
import type { PlanCardData, PlanCardStep, SensitiveOperation } from "../types"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ────────────────────────────────────────────────────────────────

function step(over: Partial<PlanCardStep> = {}): PlanCardStep {
  return {
    id: "s1",
    description: "Gather sources from arxiv",
    agent_type: "researcher",
    depends_on: [],
    estimated_cost_min: 0.01,
    estimated_cost_max: 0.05,
    ...over,
  }
}

function planCard(over: Partial<PlanCardData> = {}): PlanCardData {
  return {
    id: "pc-1",
    task_id: "task-123",
    summary: "Research the migration path and draft a report",
    steps: [
      step({ id: "s1", description: "Collect candidate sources", agent_type: "researcher" }),
      step({
        id: "s2",
        description: "Synthesize findings",
        agent_type: "writer",
        depends_on: ["s1"],
      }),
    ],
    estimated_cost_min: 0.12,
    estimated_cost_max: 0.48,
    estimated_duration_seconds_min: 30,
    estimated_duration_seconds_max: 120,
    external_resources: { domains: ["arxiv.org"], tools: ["web_search"] },
    sensitive_operations: [],
    output_format: "markdown",
    status: "pending_approval",
    ...over,
  }
}

/** Parse the JSON body the component passed to apiFetch on call index `i`. */
function bodyOf(callIndex = 0): Record<string, unknown> {
  const [, options] = apiFetchMock.mock.calls[callIndex]
  return JSON.parse((options as RequestInit).body as string)
}

beforeEach(() => {
  apiFetchMock.mockReset()
  // Default: a fast, successful POST. Individual tests override as needed.
  apiFetchMock.mockResolvedValue({})
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Rendering - header & estimates ────────────────────────────────────────────

describe("PlanCard - header & estimates", () => {
  it("renders the eyebrow, the plan summary heading, and the four action buttons", () => {
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={vi.fn()} />)

    expect(screen.getByText("Plan Card · pending approval")).toBeInTheDocument()
    expect(
      screen.getByRole("heading", { name: "Research the migration path and draft a report" }),
    ).toBeInTheDocument()

    expect(screen.getByRole("button", { name: /reject/i })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /restart/i })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /^edit/i })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /^approve$/i })).toBeInTheDocument()
  })

  it("does not render the low-confidence badge by default", () => {
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={vi.fn()} />)
    expect(screen.queryByText(/low confidence/i)).not.toBeInTheDocument()
  })

  it("renders the low-confidence badge when best_effort_low_confidence is set", () => {
    render(
      <PlanCard
        taskId="task-123"
        planCard={planCard({ best_effort_low_confidence: true })}
        onResolved={vi.fn()}
      />,
    )
    expect(screen.getByText(/low confidence/i)).toBeInTheDocument()
  })

  it("formats numeric cost estimates to four decimals", () => {
    render(
      <PlanCard
        taskId="task-123"
        planCard={planCard({ estimated_cost_min: 0.12, estimated_cost_max: 0.48 })}
        onResolved={vi.fn()}
      />,
    )
    expect(screen.getByText("$0.1200 - $0.4800")).toBeInTheDocument()
  })

  it("coerces string-typed cost estimates through Number(...).toFixed(4)", () => {
    render(
      <PlanCard
        taskId="task-123"
        planCard={planCard({ estimated_cost_min: "1.5", estimated_cost_max: "2" })}
        onResolved={vi.fn()}
      />,
    )
    expect(screen.getByText("$1.5000 - $2.0000")).toBeInTheDocument()
  })

  it("renders the duration bracket in seconds", () => {
    render(
      <PlanCard
        taskId="task-123"
        planCard={planCard({
          estimated_duration_seconds_min: 30,
          estimated_duration_seconds_max: 120,
        })}
        onResolved={vi.fn()}
      />,
    )
    expect(screen.getByText("30s - 120s")).toBeInTheDocument()
  })

  it("renders the output format value", () => {
    render(
      <PlanCard
        taskId="task-123"
        planCard={planCard({ output_format: "json" })}
        onResolved={vi.fn()}
      />,
    )
    expect(screen.getByText("json")).toBeInTheDocument()
  })
})

// ── Rendering - steps ─────────────────────────────────────────────────────────

describe("PlanCard - steps list", () => {
  it("renders every step with 1-based numbering and the agent type", () => {
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={vi.fn()} />)

    expect(screen.getByText("Steps (2)")).toBeInTheDocument()

    const list = screen.getByRole("list")
    const items = within(list).getAllByRole("listitem")
    expect(items).toHaveLength(2)

    expect(within(items[0]).getByText("1")).toBeInTheDocument()
    expect(within(items[0]).getByText("Collect candidate sources")).toBeInTheDocument()
    expect(within(items[0]).getByText("researcher")).toBeInTheDocument()

    expect(within(items[1]).getByText("2")).toBeInTheDocument()
    expect(within(items[1]).getByText("Synthesize findings")).toBeInTheDocument()
    expect(within(items[1]).getByText("writer")).toBeInTheDocument()
  })

  it("shows the depends-on suffix only for steps with dependencies", () => {
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={vi.fn()} />)

    // The second step depends on s1; the first depends on nothing.
    expect(screen.getByText("depends on s1")).toBeInTheDocument()
    expect(screen.getAllByText(/^depends on/)).toHaveLength(1)
  })

  it("joins multiple dependencies with commas", () => {
    render(
      <PlanCard
        taskId="task-123"
        planCard={planCard({
          steps: [
            step({ id: "s1" }),
            step({ id: "s2" }),
            step({ id: "s3", depends_on: ["s1", "s2"] }),
          ],
        })}
        onResolved={vi.fn()}
      />,
    )
    expect(screen.getByText("depends on s1, s2")).toBeInTheDocument()
  })
})

// ── Rendering - external resources ─────────────────────────────────────────────

describe("PlanCard - external resources", () => {
  it("renders both domain and tool chips when present", () => {
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={vi.fn()} />)
    expect(screen.getByText("External resources")).toBeInTheDocument()
    expect(screen.getByText("arxiv.org")).toBeInTheDocument()
    expect(screen.getByText("web_search")).toBeInTheDocument()
  })

  it("renders the block for domains-only", () => {
    render(
      <PlanCard
        taskId="task-123"
        planCard={planCard({ external_resources: { domains: ["example.com"] } })}
        onResolved={vi.fn()}
      />,
    )
    expect(screen.getByText("External resources")).toBeInTheDocument()
    expect(screen.getByText("example.com")).toBeInTheDocument()
  })

  it("renders the block for tools-only", () => {
    render(
      <PlanCard
        taskId="task-123"
        planCard={planCard({ external_resources: { tools: ["shell"] } })}
        onResolved={vi.fn()}
      />,
    )
    expect(screen.getByText("External resources")).toBeInTheDocument()
    expect(screen.getByText("shell")).toBeInTheDocument()
  })

  it("hides the block when both domains and tools are empty arrays", () => {
    render(
      <PlanCard
        taskId="task-123"
        planCard={planCard({ external_resources: { domains: [], tools: [] } })}
        onResolved={vi.fn()}
      />,
    )
    expect(screen.queryByText("External resources")).not.toBeInTheDocument()
  })

  it("hides the block when the external_resources keys are absent (nullish-coalesce path)", () => {
    render(
      <PlanCard
        taskId="task-123"
        planCard={planCard({ external_resources: {} })}
        onResolved={vi.fn()}
      />,
    )
    expect(screen.queryByText("External resources")).not.toBeInTheDocument()
  })
})

// ── Rendering - sensitive operations ───────────────────────────────────────────

describe("PlanCard - sensitive operations", () => {
  it("hides the sensitive-operations block when the list is empty", () => {
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={vi.fn()} />)
    expect(screen.queryByText(/Sensitive operations/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Tier 3 operations require PIN/)).not.toBeInTheDocument()
  })

  it("renders each sensitive operation with its tier, category, and operation", () => {
    const ops: SensitiveOperation[] = [
      { operation: "rm -rf /data", tier: 3, category: "filesystem" },
      { operation: "POST /charges", tier: 2, category: "payments" },
    ]
    render(
      <PlanCard
        taskId="task-123"
        planCard={planCard({ sensitive_operations: ops })}
        onResolved={vi.fn()}
      />,
    )

    expect(screen.getByText("Sensitive operations (2)")).toBeInTheDocument()
    expect(screen.getByText("tier 3")).toBeInTheDocument()
    expect(screen.getByText("tier 2")).toBeInTheDocument()
    expect(screen.getByText("filesystem")).toBeInTheDocument()
    expect(screen.getByText("payments")).toBeInTheDocument()
    expect(screen.getByText(/rm -rf \/data/)).toBeInTheDocument()
    expect(screen.getByText(/POST \/charges/)).toBeInTheDocument()
    expect(screen.getByText(/Tier 3 operations require PIN entry/)).toBeInTheDocument()
  })
})

// ── Interaction - Approve / Reject / Restart ───────────────────────────────────

describe("PlanCard - approve / reject / restart", () => {
  it("focuses the Approve button on mount", async () => {
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={vi.fn()} />)
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^approve$/i })).toHaveFocus(),
    )
  })

  it("POSTs action 'approved' and resolves to the 'execute' phase", async () => {
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PlanCard taskId="task-777" planCard={planCard()} onResolved={onResolved} />)

    await user.click(screen.getByRole("button", { name: /^approve$/i }))

    await waitFor(() => expect(onResolved).toHaveBeenCalledWith("execute"))
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/v1/tasks/task-777/plan-card/respond",
      expect.objectContaining({ method: "POST" }),
    )
    expect(bodyOf()).toEqual({ action: "approved" })
  })

  it("POSTs action 'rejected' and resolves to the 'cancelled' phase", async () => {
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={onResolved} />)

    await user.click(screen.getByRole("button", { name: /reject/i }))

    await waitFor(() => expect(onResolved).toHaveBeenCalledWith("cancelled"))
    expect(bodyOf()).toEqual({ action: "rejected" })
  })

  it("POSTs action 'restarted' and resolves to the 'intake' phase", async () => {
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={onResolved} />)

    await user.click(screen.getByRole("button", { name: /restart/i }))

    await waitFor(() => expect(onResolved).toHaveBeenCalledWith("intake"))
    expect(bodyOf()).toEqual({ action: "restarted" })
  })

  it("flips the Approve label to 'Approving…' while the submit is in flight", async () => {
    let release!: (value: unknown) => void
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={onResolved} />)

    await user.click(screen.getByRole("button", { name: /^approve$/i }))

    await waitFor(() => expect(screen.getByRole("button", { name: /approving…/i })).toBeInTheDocument())

    await act(async () => { release({}) })
    await waitFor(() => expect(onResolved).toHaveBeenCalledWith("execute"))
  })

  it("disables every action while a submit is in flight and ignores re-entrant clicks", async () => {
    let release!: (value: unknown) => void
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={onResolved} />)

    const reject = screen.getByRole("button", { name: /reject/i })
    const restart = screen.getByRole("button", { name: /restart/i })
    const edit = screen.getByRole("button", { name: /^edit/i })
    const approve = screen.getByRole("button", { name: /approving…|^approve$/i })

    await user.click(approve)

    await waitFor(() => expect(reject).toBeDisabled())
    expect(restart).toBeDisabled()
    expect(edit).toBeDisabled()
    expect(screen.getByRole("button", { name: /approving…/i })).toBeDisabled()

    // A second (forced) click while disabled must not start a second request.
    await user.click(reject)
    expect(apiFetchMock).toHaveBeenCalledTimes(1)

    await act(async () => { release({}) })
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
  })
})

// ── Interaction - error handling ───────────────────────────────────────────────

describe("PlanCard - error handling", () => {
  it("surfaces an Error message, clears submitting, and leaves onResolved uncalled", async () => {
    apiFetchMock.mockRejectedValueOnce(new Error("HTTP 500"))
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={onResolved} />)

    await user.click(screen.getByRole("button", { name: /^approve$/i }))

    expect(await screen.findByText("HTTP 500")).toBeInTheDocument()
    expect(onResolved).not.toHaveBeenCalled()
    // submitting reset to null → the Approve label is back and buttons usable.
    await waitFor(() => expect(screen.getByRole("button", { name: /^approve$/i })).toBeEnabled())

    // A subsequent successful retry resolves.
    apiFetchMock.mockResolvedValueOnce({})
    await user.click(screen.getByRole("button", { name: /^approve$/i }))
    await waitFor(() => expect(onResolved).toHaveBeenCalledWith("execute"))
  })

  it("falls back to the literal 'Failed' when a non-Error value is thrown", async () => {
    apiFetchMock.mockRejectedValueOnce("boom")
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={onResolved} />)

    await user.click(screen.getByRole("button", { name: /reject/i }))

    expect(await screen.findByText("Failed")).toBeInTheDocument()
    expect(onResolved).not.toHaveBeenCalled()
  })
})

// ── Interaction - edit panel ───────────────────────────────────────────────────

describe("PlanCard - edit panel", () => {
  it("opens the edit panel and hides the action footer", async () => {
    const user = userEvent.setup()
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={vi.fn()} />)

    await user.click(screen.getByRole("button", { name: /^edit/i }))

    expect(screen.getByText("Edit instructions")).toBeInTheDocument()
    expect(screen.getByPlaceholderText(/Use arxiv only/)).toBeInTheDocument()
    // Footer buttons are gone while editing.
    expect(screen.queryByRole("button", { name: /reject/i })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /^approve$/i })).not.toBeInTheDocument()
    // The edit panel's own buttons are present.
    expect(screen.getByRole("button", { name: /^cancel$/i })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /submit edits/i })).toBeInTheDocument()
  })

  it("keeps Submit edits disabled until non-whitespace text is entered", async () => {
    const user = userEvent.setup()
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={vi.fn()} />)

    await user.click(screen.getByRole("button", { name: /^edit/i }))
    const submit = screen.getByRole("button", { name: /submit edits/i })
    const textarea = screen.getByPlaceholderText(/Use arxiv only/)

    expect(submit).toBeDisabled()

    // Whitespace-only stays disabled (trim() guard).
    await user.type(textarea, "   ")
    expect(submit).toBeDisabled()

    await user.type(textarea, "skip step 3")
    expect(submit).toBeEnabled()
  })

  it("POSTs action 'edited' with the edits payload and resolves to the 'plan' phase", async () => {
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PlanCard taskId="task-555" planCard={planCard()} onResolved={onResolved} />)

    await user.click(screen.getByRole("button", { name: /^edit/i }))
    await user.type(screen.getByPlaceholderText(/Use arxiv only/), "use arxiv only")
    await user.click(screen.getByRole("button", { name: /submit edits/i }))

    await waitFor(() => expect(onResolved).toHaveBeenCalledWith("plan"))
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/v1/tasks/task-555/plan-card/respond",
      expect.objectContaining({ method: "POST" }),
    )
    expect(bodyOf()).toEqual({
      action: "edited",
      edits: [{ target: "all", change: "use arxiv only" }],
    })
  })

  it("Cancel closes the edit panel, clears the draft, and restores the footer", async () => {
    const user = userEvent.setup()
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={vi.fn()} />)

    await user.click(screen.getByRole("button", { name: /^edit/i }))
    await user.type(screen.getByPlaceholderText(/Use arxiv only/), "some draft text")
    await user.click(screen.getByRole("button", { name: /^cancel$/i }))

    // Panel gone, footer back.
    expect(screen.queryByText("Edit instructions")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: /^approve$/i })).toBeInTheDocument()
    expect(apiFetchMock).not.toHaveBeenCalled()

    // Re-opening shows an empty textarea (draft was cleared).
    await user.click(screen.getByRole("button", { name: /^edit/i }))
    expect(screen.getByPlaceholderText(/Use arxiv only/)).toHaveValue("")
  })

  it("surfaces an error from a failed edit submit without resolving", async () => {
    apiFetchMock.mockRejectedValueOnce(new Error("edit rejected"))
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PlanCard taskId="task-123" planCard={planCard()} onResolved={onResolved} />)

    await user.click(screen.getByRole("button", { name: /^edit/i }))
    await user.type(screen.getByPlaceholderText(/Use arxiv only/), "bad edit")
    await user.click(screen.getByRole("button", { name: /submit edits/i }))

    expect(await screen.findByText("edit rejected")).toBeInTheDocument()
    expect(onResolved).not.toHaveBeenCalled()
    // The edit panel is still open (footer not restored), submit re-enabled.
    await waitFor(() => expect(screen.getByRole("button", { name: /submit edits/i })).toBeEnabled())
  })
})
