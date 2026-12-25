/**
 * AgentClarificationCard - coverage for the mandatory clarification card.
 *
 * The component's only I/O seam is `apiFetch` from "../../lib/api"; everything
 * else is local React state + three react-query mutations (submit / useDefaults
 * / alwaysAllow) hung off a QueryClient. We mock apiFetch, wrap renders in a
 * fresh retry-disabled QueryClientProvider (per the useAlerts idiom), and drive
 * interactions with userEvent. lucide-react icons render as inline <svg> for
 * free, so they are left unmocked.
 *
 * Branches covered:
 *   - headline + microcopy: pre-research gate (inRun falsy) vs in-run pause
 *   - reason override vs the generic pre-research blurb
 *   - question/option rendering: numbering, recommended badge, "Your words"
 *     custom badge, option detail, default selection = recommended
 *   - selecting a different option flips the highlighted answer
 *   - custom-text option reveals a textarea, typing updates it, empty text
 *     shows the inline warning + disables Submit (customTextValid=false),
 *     non-empty text re-enables it and is sent (trimmed) in the payload
 *   - Submit mutation: onSubmitStart fires synchronously, payload shape,
 *     invalidateQueries on success, onSubmitSettled(true), pending spinner,
 *     busy disables every button
 *   - Submit failure: onSubmitSettled(false), both error banners render
 *   - Use-recommended-defaults mutation: distinct payload, pending spinner
 *   - Always-allow button: present only when inRun, payload carries
 *     always_allow_session, hidden on the pre-research gate
 *
 * Vitest, jsdom (per vitest.config.ts). Extensionless imports match the project
 * idiom; no router is needed (the component imports none).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

// ── apiFetch mock (the component's only module dependency) ──────────────────
// Path is relative to this test file (src/components/agent/__tests__), so the
// lib/ dir is three levels up - the component resolves it as ../../lib/api from
// one level shallower.
vi.mock("../../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../../lib/api"
import { AgentClarificationCard } from "../AgentClarificationCard"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ────────────────────────────────────────────────────────────────

type Question = Parameters<typeof AgentClarificationCard>[0]["questions"][number]

function question(over: Partial<Question> = {}): Question {
  return {
    key: "scope",
    prompt: "How wide should the research be?",
    recommended: "b",
    options: [
      { id: "a", label: "Narrow", detail: "Just the headline finding" },
      { id: "b", label: "Balanced", detail: "A few angles" },
      { id: "c", label: "Broad" },
    ],
    ...over,
  }
}

function customQuestion(over: Partial<Question> = {}): Question {
  return {
    key: "tone",
    prompt: "Anything specific you want me to keep in mind?",
    recommended: "x",
    options: [
      { id: "x", label: "No, defaults are fine" },
      {
        id: "y",
        label: "Let me describe it",
        requires_custom_text: true,
        placeholder: "Type the constraint…",
      },
    ],
    ...over,
  }
}

// ── Provider wrapper: a fresh, retry-disabled QueryClient per render ─────────

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  })
}

function renderCard(
  props: Partial<Parameters<typeof AgentClarificationCard>[0]> = {},
  client: QueryClient = makeClient(),
) {
  const fullProps: Parameters<typeof AgentClarificationCard>[0] = {
    runId: "run-1",
    questions: [question()],
    ...props,
  }
  const utils = render(
    <QueryClientProvider client={client}>
      <AgentClarificationCard {...fullProps} />
    </QueryClientProvider>,
  )
  return { ...utils, client }
}

beforeEach(() => {
  apiFetchMock.mockReset()
  // Default: a never-resolving network so a click leaves the card in its
  // pending/busy state for spinner + disabled assertions. Tests that need a
  // resolved/rejected mutation override this per-call.
  apiFetchMock.mockReturnValue(new Promise(() => {}))
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Headline + microcopy ─────────────────────────────────────────────────────

describe("AgentClarificationCard - headline & microcopy", () => {
  it("renders the pre-research gate headline when inRun is falsy", () => {
    renderCard({ inRun: false })
    expect(screen.getByText("Quick check before research")).toBeInTheDocument()
    expect(screen.getByText("Help me pick the right direction")).toBeInTheDocument()
    // Footer hint for the pre-research gate.
    expect(screen.getByText("No research runs until you choose.")).toBeInTheDocument()
  })

  it("renders the in-run pause headline when inRun is true", () => {
    renderCard({ inRun: true })
    expect(screen.getByText("I need one choice before continuing")).toBeInTheDocument()
    expect(screen.getByText("Help me decide what to do next")).toBeInTheDocument()
    expect(screen.getByText("Saves your choice for repeats this run only.")).toBeInTheDocument()
  })

  it("shows the generic blurb when no reason is given", () => {
    renderCard()
    expect(
      screen.getByText(/I've drafted an initial plan\. Before I start researching/i),
    ).toBeInTheDocument()
  })

  it("shows the supplied reason verbatim, overriding the generic blurb", () => {
    renderCard({ reason: "A preflight check failed - pick how to recover." })
    expect(
      screen.getByText("A preflight check failed - pick how to recover."),
    ).toBeInTheDocument()
    expect(screen.queryByText(/I've drafted an initial plan/i)).toBeNull()
  })

  it("falls back to the generic blurb when reason is explicitly null", () => {
    renderCard({ reason: null })
    expect(screen.getByText(/I've drafted an initial plan/i)).toBeInTheDocument()
  })
})

// ── Question / option rendering ───────────────────────────────────────────────

describe("AgentClarificationCard - question rendering", () => {
  it("numbers questions and renders prompts + options", () => {
    renderCard({
      questions: [
        question({ key: "scope", prompt: "Scope?" }),
        question({ key: "depth", prompt: "Depth?", recommended: "a" }),
      ],
    })
    expect(screen.getByText("Scope?")).toBeInTheDocument()
    expect(screen.getByText("Depth?")).toBeInTheDocument()
    // Numbering badges 1. and 2.
    expect(screen.getByText("1.")).toBeInTheDocument()
    expect(screen.getByText("2.")).toBeInTheDocument()
    // Option labels appear for each question (two questions → two of each).
    expect(screen.getAllByText("Narrow")).toHaveLength(2)
  })

  it("marks the recommended option with a Recommended badge", () => {
    renderCard({ questions: [question({ recommended: "b" })] })
    expect(screen.getByText("Recommended")).toBeInTheDocument()
  })

  it("renders option detail text when present and omits it otherwise", () => {
    renderCard({ questions: [question()] })
    expect(screen.getByText("Just the headline finding")).toBeInTheDocument()
    expect(screen.getByText("A few angles")).toBeInTheDocument()
    // Option "c" (Broad) has no detail.
    expect(screen.queryByText(/Broad detail/i)).toBeNull()
  })

  it("pre-selects the recommended option for each question", () => {
    renderCard({ questions: [question({ recommended: "b" })] })
    // The recommended option button carries the selected (purple) styling.
    const balanced = screen.getByRole("button", { name: /Balanced/ })
    expect(balanced.className).toContain("border-purple-400/50")
    const narrow = screen.getByRole("button", { name: /Narrow/ })
    expect(narrow.className).not.toContain("border-purple-400/50")
  })

  it("labels a custom-text option with the 'Your words' badge", () => {
    renderCard({ questions: [customQuestion()] })
    expect(screen.getByText("Your words")).toBeInTheDocument()
  })
})

// ── Selection ─────────────────────────────────────────────────────────────────

describe("AgentClarificationCard - selecting options", () => {
  it("flips the highlighted answer when a different option is clicked", async () => {
    const user = userEvent.setup()
    renderCard({ questions: [question({ recommended: "b" })] })

    const narrow = screen.getByRole("button", { name: /Narrow/ })
    expect(narrow.className).not.toContain("border-purple-400/50")

    await user.click(narrow)

    expect(narrow.className).toContain("border-purple-400/50")
    const balanced = screen.getByRole("button", { name: /Balanced/ })
    expect(balanced.className).not.toContain("border-purple-400/50")
  })

  it("sends the user's chosen option (not the recommended) in the submit payload", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ ok: true })
    renderCard({ questions: [question({ key: "scope", recommended: "b" })] })

    await user.click(screen.getByRole("button", { name: /Broad/ }))
    await user.click(screen.getByRole("button", { name: /Submit answers/ }))

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalled())
    const [, opts] = apiFetchMock.mock.calls[0]
    expect(JSON.parse(opts.body)).toEqual({
      clarification_answers: [{ question_key: "scope", option_id: "c" }],
    })
  })
})

// ── Custom-text option ──────────────────────────────────────────────────────

describe("AgentClarificationCard - custom-text option", () => {
  it("reveals a textarea with the question placeholder when the custom option is selected", async () => {
    const user = userEvent.setup()
    renderCard({ questions: [customQuestion()] })

    // Textarea hidden until the custom option is picked.
    expect(screen.queryByRole("textbox")).toBeNull()

    await user.click(screen.getByRole("button", { name: /Let me describe it/ }))

    const textarea = screen.getByRole("textbox")
    expect(textarea).toBeInTheDocument()
    expect(textarea).toHaveAttribute("placeholder", "Type the constraint…")
  })

  it("falls back to the default placeholder when the option supplies none", async () => {
    const user = userEvent.setup()
    renderCard({
      questions: [
        customQuestion({
          options: [
            { id: "x", label: "No" },
            { id: "y", label: "Custom", requires_custom_text: true },
          ],
        }),
      ],
    })
    await user.click(screen.getByRole("button", { name: /Custom/ }))
    expect(screen.getByRole("textbox")).toHaveAttribute("placeholder", "Type your answer…")
  })

  it("warns and disables Submit while the required custom text is empty", async () => {
    const user = userEvent.setup()
    renderCard({ questions: [customQuestion()] })

    await user.click(screen.getByRole("button", { name: /Let me describe it/ }))

    expect(screen.getByText("Type your instruction before submitting.")).toBeInTheDocument()
    const submit = screen.getByRole("button", { name: /Submit answers/ })
    expect(submit).toBeDisabled()
    expect(submit).toHaveAttribute("title", "Type your custom answer before submitting")
  })

  it("re-enables Submit and sends the trimmed custom text once the user types", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ ok: true })
    renderCard({ questions: [customQuestion({ key: "tone" })] })

    await user.click(screen.getByRole("button", { name: /Let me describe it/ }))
    await user.type(screen.getByRole("textbox"), "  keep it concise  ")

    // Warning cleared, button enabled.
    expect(screen.queryByText("Type your instruction before submitting.")).toBeNull()
    const submit = screen.getByRole("button", { name: /Submit answers/ })
    expect(submit).toBeEnabled()

    await user.click(submit)
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalled())
    const [, opts] = apiFetchMock.mock.calls[0]
    expect(JSON.parse(opts.body)).toEqual({
      clarification_answers: [
        { question_key: "tone", option_id: "y", custom_text: "keep it concise" },
      ],
    })
  })

  it("hides the textarea again when the user switches away from the custom option", async () => {
    const user = userEvent.setup()
    renderCard({ questions: [customQuestion()] })

    await user.click(screen.getByRole("button", { name: /Let me describe it/ }))
    expect(screen.getByRole("textbox")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /No, defaults are fine/ }))
    expect(screen.queryByRole("textbox")).toBeNull()
  })
})

// ── Submit mutation ───────────────────────────────────────────────────────────

describe("AgentClarificationCard - submit", () => {
  it("POSTs the recommended answers to the run input endpoint by default", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ ok: true })
    renderCard({ runId: "run-77", questions: [question({ key: "scope", recommended: "b" })] })

    await user.click(screen.getByRole("button", { name: /Submit answers/ }))

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalled())
    const [path, opts] = apiFetchMock.mock.calls[0]
    expect(path).toBe("/v1/agent-runs/run-77/input")
    expect(opts.method).toBe("POST")
    expect(JSON.parse(opts.body)).toEqual({
      clarification_answers: [{ question_key: "scope", option_id: "b" }],
    })
  })

  it("fires onSubmitStart synchronously and onSubmitSettled(true) on success", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ ok: true })
    const onSubmitStart = vi.fn()
    const onSubmitSettled = vi.fn()
    renderCard({ onSubmitStart, onSubmitSettled })

    await user.click(screen.getByRole("button", { name: /Submit answers/ }))

    expect(onSubmitStart).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(onSubmitSettled).toHaveBeenCalledWith(true))
  })

  it("invalidates the agent-run query on success", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ ok: true })
    const client = makeClient()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")
    renderCard({ runId: "run-abc" }, client)

    await user.click(screen.getByRole("button", { name: /Submit answers/ }))

    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["agent-run", "run-abc"] }),
    )
  })

  it("shows the submitting spinner and disables every button while pending", async () => {
    const user = userEvent.setup()
    // Default mock is a never-resolving promise → stays pending.
    renderCard({ inRun: true })

    await user.click(screen.getByRole("button", { name: /Submit answers/ }))

    expect(screen.getByText("Submitting…")).toBeInTheDocument()
    // All footer CTAs disabled while busy.
    expect(screen.getByRole("button", { name: /Submitting…/ })).toBeDisabled()
    expect(screen.getByRole("button", { name: /Use recommended defaults/ })).toBeDisabled()
    expect(screen.getByRole("button", { name: /Always allow/ })).toBeDisabled()
    // Option buttons disabled too.
    expect(screen.getByRole("button", { name: /Narrow/ })).toBeDisabled()
  })

  it("rolls back via onSubmitSettled(false) and shows both error banners on failure", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockRejectedValue(new Error("network down"))
    const onSubmitSettled = vi.fn()
    renderCard({ onSubmitSettled })

    await user.click(screen.getByRole("button", { name: /Submit answers/ }))

    await waitFor(() => expect(onSubmitSettled).toHaveBeenCalledWith(false))
    // Generic connection banner.
    expect(
      await screen.findByText("Couldn't submit - check your connection and try again."),
    ).toBeInTheDocument()
    // Error-message banner echoes the thrown message.
    expect(screen.getByText("network down")).toBeInTheDocument()
  })

  it("shows the generic 'Failed to submit' message when the error carries no message", async () => {
    const user = userEvent.setup()
    // Reject with a value whose `.message` is undefined (not just empty) so the
    // `?? "Failed to submit. Try again."` fallback engages - `??` only triggers
    // on nullish, so an Error("") would render the empty string instead.
    apiFetchMock.mockRejectedValue({ name: "weird" })
    renderCard()

    await user.click(screen.getByRole("button", { name: /Submit answers/ }))

    // Generic connection banner always shows; the message banner falls back.
    expect(
      await screen.findByText("Couldn't submit - check your connection and try again."),
    ).toBeInTheDocument()
    expect(screen.getByText("Failed to submit. Try again.")).toBeInTheDocument()
  })
})

// ── Use recommended defaults ──────────────────────────────────────────────────

describe("AgentClarificationCard - use recommended defaults", () => {
  it("POSTs use_recommended_defaults instead of the answer payload", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ ok: true })
    const onSubmitStart = vi.fn()
    const onSubmitSettled = vi.fn()
    renderCard({ runId: "run-9", onSubmitStart, onSubmitSettled })

    await user.click(screen.getByRole("button", { name: /Use recommended defaults/ }))

    expect(onSubmitStart).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalled())
    const [path, opts] = apiFetchMock.mock.calls[0]
    expect(path).toBe("/v1/agent-runs/run-9/input")
    expect(JSON.parse(opts.body)).toEqual({ use_recommended_defaults: true })
    await waitFor(() => expect(onSubmitSettled).toHaveBeenCalledWith(true))
  })

  it("shows the Resuming spinner while the defaults mutation is pending", async () => {
    const user = userEvent.setup()
    renderCard()
    await user.click(screen.getByRole("button", { name: /Use recommended defaults/ }))
    expect(screen.getByText("Resuming…")).toBeInTheDocument()
    // Submit button is disabled while another mutation is busy.
    expect(screen.getByRole("button", { name: /Submit answers/ })).toBeDisabled()
  })
})

// ── Always allow (in-run only) ────────────────────────────────────────────────

describe("AgentClarificationCard - always allow for this session", () => {
  it("is not rendered on the pre-research gate (inRun falsy)", () => {
    renderCard({ inRun: false })
    expect(screen.queryByRole("button", { name: /Always allow/ })).toBeNull()
  })

  it("renders only when inRun and POSTs always_allow_session with the answers", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ ok: true })
    renderCard({ runId: "run-5", inRun: true, questions: [question({ key: "scope", recommended: "b" })] })

    const btn = screen.getByRole("button", { name: /Always allow/ })
    expect(btn).toBeInTheDocument()
    await user.click(btn)

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalled())
    const [path, opts] = apiFetchMock.mock.calls[0]
    expect(path).toBe("/v1/agent-runs/run-5/input")
    expect(JSON.parse(opts.body)).toEqual({
      clarification_answers: [{ question_key: "scope", option_id: "b" }],
      always_allow_session: true,
    })
  })

  it("shows the Saving spinner while the always-allow mutation is pending", async () => {
    const user = userEvent.setup()
    renderCard({ inRun: true })
    await user.click(screen.getByRole("button", { name: /Always allow/ }))
    expect(screen.getByText("Saving…")).toBeInTheDocument()
  })
})
