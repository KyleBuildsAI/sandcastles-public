/**
 * ApprovalBanner - React component coverage.
 *
 * ApprovalBanner is a presentational approval card that defers all I/O to the
 * `useResolveApproval` mutation hook (its only module dependency). We mock
 * "../../hooks/useTasks" so each test can pin the mutation's surface
 * (mutate / isPending / isError / error) and assert what the component renders
 * and which payload it dispatches.
 *
 * Covered branches:
 *   - Always-on chrome: heading, tier badge, category, summary.
 *   - pin_required=false  → no PIN field; Approve enabled; approve payload omits pin.
 *   - pin_required=true   → PIN field present; Approve disabled until pin.length>=4;
 *                           onChange strips non-digits; maxLength caps at 6;
 *                           approve payload carries the PIN.
 *   - Reject always sends {decision:"rejected"} with no pin.
 *   - isPending           → both buttons disabled.
 *   - isError             → error message rendered from (error as Error).message.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

// ── Mock the sole I/O seam: useResolveApproval ──────────────────────────────
// We replace the hook with a vi.fn() that returns a controllable mutation
// object, so the component never touches react-query or the network.
const mutate = vi.fn()
let mutationState: {
  mutate: typeof mutate
  isPending: boolean
  isError: boolean
  error: unknown
}

vi.mock("../../hooks/useTasks", () => ({
  useResolveApproval: () => mutationState,
}))

import ApprovalBanner from "../ApprovalBanner"

interface Approval {
  id: string
  tier: number
  category: string
  summary: string
  pin_required: boolean
}

function approval(over: Partial<Approval> = {}): Approval {
  return {
    id: "appr-1",
    tier: 2,
    category: "filesystem.write",
    summary: "Agent wants to overwrite /etc/hosts",
    pin_required: false,
    ...over,
  }
}

beforeEach(() => {
  mutate.mockReset()
  // Fresh, idle mutation surface for every test.
  mutationState = { mutate, isPending: false, isError: false, error: null }
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Always-rendered chrome ───────────────────────────────────────────────────

describe("ApprovalBanner - static content", () => {
  it("renders the heading, tier badge, category and summary", () => {
    render(
      <ApprovalBanner
        approval={approval({ tier: 3, category: "network.egress", summary: "Call an external API" })}
      />,
    )
    expect(screen.getByText("Approval Required")).toBeInTheDocument()
    expect(screen.getByText("Tier 3")).toBeInTheDocument()
    expect(screen.getByText("network.egress")).toBeInTheDocument()
    expect(screen.getByText("Call an external API")).toBeInTheDocument()
  })

  it("renders both action buttons", () => {
    render(<ApprovalBanner approval={approval()} />)
    expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Reject" })).toBeInTheDocument()
  })
})

// ── pin_required = false ─────────────────────────────────────────────────────

describe("ApprovalBanner - no PIN required", () => {
  it("does not render the PIN input", () => {
    render(<ApprovalBanner approval={approval({ pin_required: false })} />)
    expect(screen.queryByPlaceholderText("PIN")).not.toBeInTheDocument()
  })

  it("enables Approve when idle and no PIN is required", () => {
    render(<ApprovalBanner approval={approval({ pin_required: false })} />)
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled()
  })

  it("approving dispatches an 'approved' decision with pin undefined", async () => {
    const user = userEvent.setup()
    render(<ApprovalBanner approval={approval({ id: "x9", pin_required: false })} />)

    await user.click(screen.getByRole("button", { name: "Approve" }))

    expect(mutate).toHaveBeenCalledTimes(1)
    expect(mutate).toHaveBeenCalledWith({ id: "x9", decision: "approved", pin: undefined })
  })
})

// ── pin_required = true ──────────────────────────────────────────────────────

describe("ApprovalBanner - PIN required", () => {
  it("renders the PIN input", () => {
    render(<ApprovalBanner approval={approval({ pin_required: true })} />)
    expect(screen.getByPlaceholderText("PIN")).toBeInTheDocument()
  })

  it("disables Approve while the PIN is shorter than 4 digits", () => {
    render(<ApprovalBanner approval={approval({ pin_required: true })} />)
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled()
  })

  it("keeps Approve disabled after typing only 3 digits", async () => {
    const user = userEvent.setup()
    render(<ApprovalBanner approval={approval({ pin_required: true })} />)

    await user.type(screen.getByPlaceholderText("PIN"), "123")

    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled()
  })

  it("enables Approve once at least 4 digits are entered", async () => {
    const user = userEvent.setup()
    render(<ApprovalBanner approval={approval({ pin_required: true })} />)

    await user.type(screen.getByPlaceholderText("PIN"), "1234")

    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled()
  })

  it("strips non-digit characters from typed input", async () => {
    const user = userEvent.setup()
    render(<ApprovalBanner approval={approval({ pin_required: true })} />)
    const input = screen.getByPlaceholderText("PIN") as HTMLInputElement

    await user.type(input, "1a2b3c4d")

    // Each onChange replaces /\D/g, so only the digits survive.
    expect(input.value).toBe("1234")
  })

  it("caps the PIN at 6 digits via maxLength", () => {
    render(<ApprovalBanner approval={approval({ pin_required: true })} />)
    const input = screen.getByPlaceholderText("PIN") as HTMLInputElement
    expect(input).toHaveAttribute("maxLength", "6")
  })

  it("approving dispatches the typed PIN with the 'approved' decision", async () => {
    const user = userEvent.setup()
    render(<ApprovalBanner approval={approval({ id: "p7", pin_required: true })} />)

    await user.type(screen.getByPlaceholderText("PIN"), "9876")
    await user.click(screen.getByRole("button", { name: "Approve" }))

    expect(mutate).toHaveBeenCalledTimes(1)
    expect(mutate).toHaveBeenCalledWith({ id: "p7", decision: "approved", pin: "9876" })
  })
})

// ── Reject ───────────────────────────────────────────────────────────────────

describe("ApprovalBanner - reject", () => {
  it("rejecting dispatches a 'rejected' decision and no pin field", async () => {
    const user = userEvent.setup()
    render(<ApprovalBanner approval={approval({ id: "r4", pin_required: true })} />)

    await user.click(screen.getByRole("button", { name: "Reject" }))

    expect(mutate).toHaveBeenCalledTimes(1)
    expect(mutate).toHaveBeenCalledWith({ id: "r4", decision: "rejected" })
  })
})

// ── isPending ────────────────────────────────────────────────────────────────

describe("ApprovalBanner - pending state", () => {
  it("disables both buttons while the mutation is pending", () => {
    mutationState = { mutate, isPending: true, isError: false, error: null }
    render(<ApprovalBanner approval={approval({ pin_required: false })} />)

    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Reject" })).toBeDisabled()
  })
})

// ── isError ──────────────────────────────────────────────────────────────────

describe("ApprovalBanner - error state", () => {
  it("renders the error message when the mutation has errored", () => {
    mutationState = { mutate, isPending: false, isError: true, error: new Error("PIN rejected") }
    render(<ApprovalBanner approval={approval()} />)

    expect(screen.getByText("PIN rejected")).toBeInTheDocument()
  })

  it("does not render an error message when there is no error", () => {
    render(<ApprovalBanner approval={approval()} />)
    expect(screen.queryByText("PIN rejected")).not.toBeInTheDocument()
  })
})
