/**
 * PermissionPrompt - permission slide-in card (§A.5 / §A.3).
 *
 * The component's only I/O seam is `apiFetch` from "../../lib/api"; everything
 * else is local React state, lucide-react icons (rendered for free), and DOM.
 * We mock apiFetch and render directly - no router/react-query/fetch wrapper is
 * needed. We drive every meaningful branch:
 *
 *   Non-Tier-3 (scope) mode:
 *     - the blue "Permission required" header + Lock icon
 *     - default focus lands on the "Once" button
 *     - the default four scope buttons render (once/task/project/always) with
 *       their SCOPE_HINTS, and a custom `scopeButtons` list overrides them
 *     - clicking a scope POSTs the right body; "task" adds task_id, others omit
 *     - the Deny footer button POSTs effect:"deny"
 *     - callDescription is sliced to 64 chars for the pattern
 *     - in-flight `submitting` disables buttons and ignores re-entrant clicks
 *     - a failed POST surfaces the error banner, re-enables the buttons, and
 *       leaves onResolved uncalled; non-Error rejections show "Failed"
 *
 *   Tier-3 (PIN) mode:
 *     - the red "Tier 3 - PIN required" header + ShieldAlert icon, the §A.3
 *       hard-limit copy, and the PIN input (no scope buttons, no Deny button)
 *     - default focus lands on the PIN input
 *     - non-digits are stripped on input; maxLength caps at 6
 *     - "Approve with PIN" is disabled until the PIN is >= 4 digits
 *     - clicking Approve (or pressing Enter) POSTs scope:"once"/effect:"allow"
 *     - a short PIN / in-flight submit is a no-op
 *     - the PIN POST error path surfaces the banner and re-enables submit
 *     - the Cancel button calls onResolved directly (no fetch)
 *
 * Vitest + @testing-library/react in jsdom (per vitest.config.ts).
 * Extensionless import to match the project idiom.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

// ── apiFetch mock (the component's only module dependency) ───────────────────
// The component imports "../../lib/api" from src/components/lifecycle/, which
// resolves to src/lib/api. From this test file (one level deeper, in
// __tests__/) the same module is "../../../lib/api"; vitest matches the mock by
// resolved path, so this mocks exactly what the component loads.
vi.mock("../../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../../lib/api"
import PermissionPrompt from "../PermissionPrompt"
import type { TrustPromptPayload, TrustScope } from "../types"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ────────────────────────────────────────────────────────────────

function payload(over: Partial<TrustPromptPayload> = {}): TrustPromptPayload {
  return {
    taskId: "task-123",
    callDescription: "Run shell command `ls -la /tmp`",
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

// ── Non-Tier-3 (scope) mode - rendering ──────────────────────────────────────

describe("PermissionPrompt - scope mode rendering", () => {
  it("renders the blue 'Permission required' header and the call description", () => {
    render(<PermissionPrompt payload={payload()} onResolved={vi.fn()} />)

    expect(screen.getByRole("heading", { name: "Permission required" })).toBeInTheDocument()
    expect(screen.getByText("Run shell command `ls -la /tmp`")).toBeInTheDocument()
    // No Tier-3 chrome.
    expect(screen.queryByPlaceholderText("PIN")).not.toBeInTheDocument()
    expect(screen.queryByRole("heading", { name: "Tier 3 - PIN required" })).not.toBeInTheDocument()
  })

  it("renders the four default scope buttons with their hint copy", () => {
    render(<PermissionPrompt payload={payload()} onResolved={vi.fn()} />)

    // Each button's accessible name is the scope word + its hint copy; anchor
    // on the leading scope word so /project/ doesn't also match the "always"
    // hint ("…across every project + session").
    for (const scope of ["once", "task", "project", "always"] as TrustScope[]) {
      expect(
        screen.getByRole("button", { name: new RegExp(`^${scope}`, "i") }),
      ).toBeInTheDocument()
    }
    expect(screen.getByText("This single call only")).toBeInTheDocument()
    expect(screen.getByText("Every similar call in this task")).toBeInTheDocument()
    expect(screen.getByText("Every similar call in this project")).toBeInTheDocument()
    expect(screen.getByText("Every similar call across every project + session")).toBeInTheDocument()
  })

  it("renders a Deny footer button in scope mode", () => {
    render(<PermissionPrompt payload={payload()} onResolved={vi.fn()} />)
    expect(screen.getByRole("button", { name: /deny/i })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /cancel/i })).not.toBeInTheDocument()
  })

  it("honours a custom scopeButtons list and overrides the default four", () => {
    render(
      <PermissionPrompt
        payload={payload({ scopeButtons: ["once", "always"] })}
        onResolved={vi.fn()}
      />,
    )
    expect(screen.getByRole("button", { name: /^once/i })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /^always/i })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /^task/i })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /^project/i })).not.toBeInTheDocument()
  })

  it("focuses the first (Once) button on mount", async () => {
    render(<PermissionPrompt payload={payload()} onResolved={vi.fn()} />)
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^once/i })).toHaveFocus(),
    )
  })
})

// ── Non-Tier-3 (scope) mode - submission ──────────────────────────────────────

describe("PermissionPrompt - scope submission", () => {
  it("POSTs an 'allow' rule with the scope and no task_id for a non-task scope", async () => {
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload()} onResolved={onResolved} />)

    await user.click(screen.getByRole("button", { name: /^project/i }))

    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/v1/trust/rules",
      expect.objectContaining({ method: "POST" }),
    )
    const body = bodyOf()
    expect(body).toMatchObject({
      scope: "project",
      dimension: "tool",
      effect: "allow",
      pattern: "Run shell command `ls -la /tmp`",
    })
    expect(body).not.toHaveProperty("task_id")
  })

  it("includes task_id only for the 'task' scope", async () => {
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload({ taskId: "task-999" })} onResolved={onResolved} />)

    await user.click(screen.getByRole("button", { name: /^task/i }))

    await waitFor(() => expect(onResolved).toHaveBeenCalled())
    const body = bodyOf()
    expect(body).toMatchObject({ scope: "task", task_id: "task-999" })
  })

  it("truncates a long callDescription to 64 chars for the rule pattern", async () => {
    const longDesc = "X".repeat(120)
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(
      <PermissionPrompt payload={payload({ callDescription: longDesc })} onResolved={onResolved} />,
    )

    await user.click(screen.getByRole("button", { name: /^once/i }))

    await waitFor(() => expect(onResolved).toHaveBeenCalled())
    expect((bodyOf().pattern as string).length).toBe(64)
  })

  it("POSTs a 'deny' rule from the Deny footer button", async () => {
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload()} onResolved={onResolved} />)

    await user.click(screen.getByRole("button", { name: /deny/i }))

    await waitFor(() => expect(onResolved).toHaveBeenCalled())
    expect(bodyOf()).toMatchObject({ scope: "once", effect: "deny" })
  })

  it("disables the scope buttons while a submit is in flight and ignores re-entrant clicks", async () => {
    // A controllable promise keeps the first submit pending so we can observe
    // the disabled state and prove a second click is a no-op.
    let release!: (value: unknown) => void
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload()} onResolved={onResolved} />)

    const onceBtn = screen.getByRole("button", { name: /^once/i })
    const alwaysBtn = screen.getByRole("button", { name: /^always/i })
    await user.click(onceBtn)

    // Every scope button + Deny are disabled while submitting.
    await waitFor(() => expect(onceBtn).toBeDisabled())
    expect(alwaysBtn).toBeDisabled()
    expect(screen.getByRole("button", { name: /deny/i })).toBeDisabled()

    // A second (forced) click while disabled must not start a second request.
    await user.click(alwaysBtn)
    expect(apiFetchMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      release({})
    })
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
  })

  it("surfaces an Error message and re-enables the buttons when the POST fails", async () => {
    apiFetchMock.mockRejectedValueOnce(new Error("HTTP 500"))
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload()} onResolved={onResolved} />)

    await user.click(screen.getByRole("button", { name: /^once/i }))

    expect(await screen.findByText("HTTP 500")).toBeInTheDocument()
    expect(onResolved).not.toHaveBeenCalled()
    // submitting reset to null → buttons usable again.
    await waitFor(() => expect(screen.getByRole("button", { name: /^once/i })).toBeEnabled())

    // A subsequent successful retry resolves.
    apiFetchMock.mockResolvedValueOnce({})
    await user.click(screen.getByRole("button", { name: /^once/i }))
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
  })

  it("falls back to 'Failed' when a non-Error value is thrown", async () => {
    apiFetchMock.mockRejectedValueOnce("boom")
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload()} onResolved={vi.fn()} />)

    await user.click(screen.getByRole("button", { name: /^once/i }))

    expect(await screen.findByText("Failed")).toBeInTheDocument()
  })

  it("falls back to 'Failed' when the Deny POST throws a non-Error", async () => {
    apiFetchMock.mockRejectedValueOnce("nope")
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload()} onResolved={vi.fn()} />)

    await user.click(screen.getByRole("button", { name: /deny/i }))

    expect(await screen.findByText("Failed")).toBeInTheDocument()
  })
})

// ── Tier-3 (PIN) mode - rendering ─────────────────────────────────────────────

describe("PermissionPrompt - Tier 3 PIN rendering", () => {
  it("renders the red Tier-3 header, hard-limit copy, and the PIN input", () => {
    render(<PermissionPrompt payload={payload({ hardLimitTier: 3 })} onResolved={vi.fn()} />)

    expect(screen.getByRole("heading", { name: "Tier 3 - PIN required" })).toBeInTheDocument()
    expect(screen.getByText(/§A\.3 hard limit/)).toBeInTheDocument()
    expect(screen.getByPlaceholderText("PIN")).toBeInTheDocument()
  })

  it("hides the scope buttons and the Deny button, and shows Cancel + Approve", () => {
    render(<PermissionPrompt payload={payload({ hardLimitTier: 3 })} onResolved={vi.fn()} />)

    expect(screen.queryByRole("button", { name: /^once/i })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /deny/i })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: /cancel/i })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /approve with pin/i })).toBeInTheDocument()
  })

  it("focuses the PIN input on mount", async () => {
    render(<PermissionPrompt payload={payload({ hardLimitTier: 3 })} onResolved={vi.fn()} />)
    await waitFor(() => expect(screen.getByPlaceholderText("PIN")).toHaveFocus())
  })

  it("treats tiers 1 and 2 as non-Tier-3 (scope mode)", () => {
    const { rerender } = render(
      <PermissionPrompt payload={payload({ hardLimitTier: 1 })} onResolved={vi.fn()} />,
    )
    expect(screen.getByRole("heading", { name: "Permission required" })).toBeInTheDocument()

    rerender(<PermissionPrompt payload={payload({ hardLimitTier: 2 })} onResolved={vi.fn()} />)
    expect(screen.getByRole("heading", { name: "Permission required" })).toBeInTheDocument()
  })
})

// ── Tier-3 (PIN) mode - input handling ────────────────────────────────────────

describe("PermissionPrompt - Tier 3 PIN input", () => {
  it("strips non-digit characters from the PIN as it is typed", async () => {
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload({ hardLimitTier: 3 })} onResolved={vi.fn()} />)

    const input = screen.getByPlaceholderText("PIN") as HTMLInputElement
    await user.type(input, "12ab34")
    expect(input.value).toBe("1234")
  })

  it("caps the PIN at six characters via maxLength", () => {
    render(<PermissionPrompt payload={payload({ hardLimitTier: 3 })} onResolved={vi.fn()} />)
    expect(screen.getByPlaceholderText("PIN")).toHaveAttribute("maxLength", "6")
  })

  it("disables Approve until the PIN reaches four digits", async () => {
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload({ hardLimitTier: 3 })} onResolved={vi.fn()} />)

    const approve = screen.getByRole("button", { name: /approve with pin/i })
    const input = screen.getByPlaceholderText("PIN")
    expect(approve).toBeDisabled()

    await user.type(input, "123")
    expect(approve).toBeDisabled()

    await user.type(input, "4")
    expect(approve).toBeEnabled()
  })
})

// ── Tier-3 (PIN) mode - submission ────────────────────────────────────────────

describe("PermissionPrompt - Tier 3 PIN submission", () => {
  it("POSTs a once/allow rule when Approve is clicked with a valid PIN", async () => {
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(
      <PermissionPrompt
        payload={payload({ hardLimitTier: 3, callDescription: "Delete production DB" })}
        onResolved={onResolved}
      />,
    )

    await user.type(screen.getByPlaceholderText("PIN"), "1234")
    await user.click(screen.getByRole("button", { name: /approve with pin/i }))

    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/v1/trust/rules",
      expect.objectContaining({ method: "POST" }),
    )
    expect(bodyOf()).toMatchObject({
      scope: "once",
      dimension: "tool",
      effect: "allow",
      pattern: "Delete production DB",
    })
  })

  it("submits the PIN when Enter is pressed in the input", async () => {
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload({ hardLimitTier: 3 })} onResolved={onResolved} />)

    const input = screen.getByPlaceholderText("PIN")
    await user.type(input, "9999")
    await user.type(input, "{Enter}")

    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
  })

  it("ignores Enter while the PIN is too short (no fetch, no resolve)", async () => {
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload({ hardLimitTier: 3 })} onResolved={onResolved} />)

    const input = screen.getByPlaceholderText("PIN")
    await user.type(input, "12")
    await user.type(input, "{Enter}")

    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(onResolved).not.toHaveBeenCalled()
  })

  it("ignores a re-entrant Approve click while a PIN submit is in flight", async () => {
    let release!: (value: unknown) => void
    apiFetchMock.mockReturnValueOnce(new Promise((resolve) => { release = resolve }))
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload({ hardLimitTier: 3 })} onResolved={onResolved} />)

    await user.type(screen.getByPlaceholderText("PIN"), "1234")
    const approve = screen.getByRole("button", { name: /approve with pin/i })
    await user.click(approve)

    await waitFor(() => expect(approve).toBeDisabled())
    // Force a second click while disabled - must not fire a second request.
    await user.click(approve)
    expect(apiFetchMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      release({})
    })
    await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
  })

  it("surfaces an Error and re-enables Approve when the PIN POST fails", async () => {
    apiFetchMock.mockRejectedValueOnce(new Error("PIN rejected"))
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload({ hardLimitTier: 3 })} onResolved={onResolved} />)

    await user.type(screen.getByPlaceholderText("PIN"), "1234")
    await user.click(screen.getByRole("button", { name: /approve with pin/i }))

    expect(await screen.findByText("PIN rejected")).toBeInTheDocument()
    expect(onResolved).not.toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /approve with pin/i })).toBeEnabled(),
    )
  })

  it("falls back to 'Failed' when the PIN POST throws a non-Error", async () => {
    apiFetchMock.mockRejectedValueOnce("kaboom")
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload({ hardLimitTier: 3 })} onResolved={vi.fn()} />)

    await user.type(screen.getByPlaceholderText("PIN"), "1234")
    await user.click(screen.getByRole("button", { name: /approve with pin/i }))

    expect(await screen.findByText("Failed")).toBeInTheDocument()
  })

  it("calls onResolved directly from Cancel without hitting the API", async () => {
    const onResolved = vi.fn()
    const user = userEvent.setup()
    render(<PermissionPrompt payload={payload({ hardLimitTier: 3 })} onResolved={onResolved} />)

    await user.click(screen.getByRole("button", { name: /cancel/i }))

    expect(onResolved).toHaveBeenCalledTimes(1)
    expect(apiFetchMock).not.toHaveBeenCalled()
  })
})
