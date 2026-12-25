/**
 * Coverage for ImageGenDialog - the modal that generates images via the
 * /v1/images/generate endpoint (OpenAI gpt-image-1 / Gemini Nano Banana).
 *
 * ImageGenDialog is a self-contained COMPONENT (named export). Its only I/O seam
 * is `apiFetch` from ../../lib/api, which we mock as a vi.fn(). There is no
 * react-router and no react-query here - the component calls apiFetch directly
 * (not through a hook), and every other input arrives as a prop. So we need no
 * providers; we only mock the api module.
 *
 * The test lives in src/chat/composer/__tests__/, one level deeper than the
 * component (src/chat/composer/ImageGenDialog.tsx), so:
 *   - the component import is "../ImageGenDialog"
 *   - the api mock path gains one extra "../" → "../../../lib/api"
 *
 * Branches covered:
 *   - initial focus on the textarea (useEffect)
 *   - defaultPrompt seeding vs empty default
 *   - char counter reflecting prompt length
 *   - example chips seeding the prompt
 *   - provider + size <select> changes flowing into the request body
 *   - submit happy path: request shape, onGenerated payload (with/without
 *     artifact_id and with/without conversation/project ids), trimming
 *   - submit guards: empty/whitespace prompt and busy re-entry are no-ops
 *   - ⌘/Ctrl+Enter keyboard submit (and that a plain Enter does NOT submit)
 *   - busy UI: Generating… label, disabled controls, backdrop click ignored
 *     while busy
 *   - error path: Error message rendered; non-Error stringified; busy released
 *   - close affordances: X button, Cancel button, backdrop click; inner click
 *     does not close (stopPropagation)
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

// ── Mock the only I/O seam ────────────────────────────────────────────────────
vi.mock("../../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../../lib/api"
import { ImageGenDialog } from "../ImageGenDialog"

const apiFetchMock = apiFetch as unknown as Mock

// ── Helpers ───────────────────────────────────────────────────────────────────

type Props = React.ComponentProps<typeof ImageGenDialog>

function makeProps(over: Partial<Props> = {}) {
  const props: Props = {
    conversationId: "conv-1",
    projectId: "proj-1",
    defaultPrompt: undefined,
    onClose: vi.fn(),
    onGenerated: vi.fn(),
    ...over,
  }
  return props
}

function renderDialog(over: Partial<Props> = {}) {
  const props = makeProps(over)
  const result = render(<ImageGenDialog {...props} />)
  return { ...result, props }
}

/** A fully-populated successful generate response. */
function okResponse(over: Record<string, unknown> = {}) {
  return {
    file: {
      id: "file-123",
      original_filename: "out.png",
      mime_type: "image/png",
      size_bytes: 4096,
    },
    artifact_id: "artifact-9",
    provider: "openai",
    model: "gpt-image-1",
    url: "https://cdn.example/out.png",
    ...over,
  }
}

beforeEach(() => {
  apiFetchMock.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// ── Initial render / focus / seeding ──────────────────────────────────────────

describe("ImageGenDialog - initial render", () => {
  it("renders the shell, focuses the textarea, and starts with an empty prompt", () => {
    renderDialog()
    expect(screen.getByRole("heading", { name: "Generate image" })).toBeInTheDocument()
    const ta = screen.getByPlaceholderText(/cinematic shot of a toy ship/i) as HTMLTextAreaElement
    expect(ta).toBeInTheDocument()
    expect(ta).toHaveFocus()
    expect(ta.value).toBe("")
    // Counter reads 0/4000 when empty.
    expect(screen.getByText("0/4000")).toBeInTheDocument()
  })

  it("seeds the textarea from defaultPrompt and updates the char counter", () => {
    renderDialog({ defaultPrompt: "a castle" })
    const ta = screen.getByPlaceholderText(/cinematic shot of a toy ship/i) as HTMLTextAreaElement
    expect(ta.value).toBe("a castle")
    expect(screen.getByText("8/4000")).toBeInTheDocument()
  })

  it("renders all four example chips", () => {
    renderDialog()
    expect(screen.getByRole("button", { name: /hyper-realistic medieval sandcastle/i })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /isometric pixel-art coffee shop/i })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /cyberpunk skyline/i })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /minimalist line drawing of an octopus/i })).toBeInTheDocument()
  })
})

// ── Prompt editing + example chips ────────────────────────────────────────────

describe("ImageGenDialog - prompt editing", () => {
  it("typing updates the prompt value and char counter", async () => {
    const user = userEvent.setup()
    renderDialog()
    const ta = screen.getByPlaceholderText(/cinematic shot of a toy ship/i) as HTMLTextAreaElement
    await user.type(ta, "hello")
    expect(ta.value).toBe("hello")
    expect(screen.getByText("5/4000")).toBeInTheDocument()
  })

  it("clicking an example chip seeds that prompt", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByRole("button", { name: /minimalist line drawing of an octopus/i }))
    const ta = screen.getByPlaceholderText(/cinematic shot of a toy ship/i) as HTMLTextAreaElement
    expect(ta.value).toBe("minimalist line drawing of an octopus reading a book")
  })

  it("enables the Generate button only once the prompt has non-whitespace content", async () => {
    const user = userEvent.setup()
    renderDialog()
    const generate = screen.getByRole("button", { name: /Generate/i })
    expect(generate).toBeDisabled()
    const ta = screen.getByPlaceholderText(/cinematic shot of a toy ship/i)
    await user.type(ta, "   ")
    expect(generate).toBeDisabled() // whitespace only → still disabled
    await user.type(ta, "x")
    expect(generate).toBeEnabled()
  })
})

// ── Model + size selects ──────────────────────────────────────────────────────

describe("ImageGenDialog - model and size selects", () => {
  it("defaults to auto/1024x1024 and reflects user choices", async () => {
    const user = userEvent.setup()
    renderDialog()
    // The two <select>s have no associated label/aria-label, so query by order:
    // [0] is Model, [1] is Size.
    const [model, size] = screen.getAllByRole("combobox") as HTMLSelectElement[]
    expect(model.value).toBe("auto")
    expect(size.value).toBe("1024x1024")
    await user.selectOptions(model, "gemini")
    await user.selectOptions(size, "1792x1024")
    expect(model.value).toBe("gemini")
    expect(size.value).toBe("1792x1024")
  })

  it("forwards the selected provider and size into the request body", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue(okResponse())
    renderDialog({ conversationId: "conv-1", projectId: "proj-1" })

    await user.type(screen.getByPlaceholderText(/cinematic shot of a toy ship/i), "robots")
    const [model, size] = screen.getAllByRole("combobox") as HTMLSelectElement[]
    await user.selectOptions(model, "openai")
    await user.selectOptions(size, "1024x1792")
    await user.click(screen.getByRole("button", { name: /Generate/i }))

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1))
    const [path, opts] = apiFetchMock.mock.calls[0]
    expect(path).toBe("/v1/images/generate")
    expect(opts.method).toBe("POST")
    expect(JSON.parse(opts.body)).toEqual({
      prompt: "robots",
      model: "openai",
      size: "1024x1792",
      conversation_id: "conv-1",
      project_id: "proj-1",
    })
  })
})

// ── Submit happy path ─────────────────────────────────────────────────────────

describe("ImageGenDialog - submit success", () => {
  it("sends a trimmed prompt and calls onGenerated with the full payload", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue(okResponse())
    const { props } = renderDialog({ conversationId: "conv-7", projectId: "proj-2" })

    await user.type(screen.getByPlaceholderText(/cinematic shot of a toy ship/i), "  a dragon  ")
    await user.click(screen.getByRole("button", { name: /Generate/i }))

    await waitFor(() => expect(props.onGenerated).toHaveBeenCalledTimes(1))
    expect(props.onGenerated).toHaveBeenCalledWith({
      artifactId: "artifact-9",
      fileId: "file-123",
      conversationId: "conv-7",
      url: "https://cdn.example/out.png",
      prompt: "a dragon", // trimmed
    })
    // Request body carries the trimmed prompt too.
    expect(JSON.parse(apiFetchMock.mock.calls[0][1].body).prompt).toBe("a dragon")
    // Success does not call onClose (parent handles the switch).
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it("passes through a null artifact_id and omits null conversation/project ids from the body", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue(okResponse({ artifact_id: null }))
    const { props } = renderDialog({ conversationId: null, projectId: null })

    await user.type(screen.getByPlaceholderText(/cinematic shot of a toy ship/i), "sunset")
    await user.click(screen.getByRole("button", { name: /Generate/i }))

    await waitFor(() => expect(props.onGenerated).toHaveBeenCalledTimes(1))
    expect(props.onGenerated).toHaveBeenCalledWith(
      expect.objectContaining({ artifactId: null, conversationId: null }),
    )
    const body = JSON.parse(apiFetchMock.mock.calls[0][1].body)
    expect(body.conversation_id).toBeUndefined()
    expect(body.project_id).toBeUndefined()
    expect(body.prompt).toBe("sunset")
  })
})

// ── Submit guards (no-ops) ────────────────────────────────────────────────────

describe("ImageGenDialog - submit guards", () => {
  it("does nothing when the prompt is empty", async () => {
    const user = userEvent.setup()
    const { props } = renderDialog()
    // Generate button is disabled, but the guard also protects the keyboard path.
    const ta = screen.getByPlaceholderText(/cinematic shot of a toy ship/i)
    ta.focus()
    await user.keyboard("{Meta>}{Enter}{/Meta}")
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(props.onGenerated).not.toHaveBeenCalled()
  })

  it("does nothing when the prompt is only whitespace", async () => {
    const user = userEvent.setup()
    renderDialog()
    const ta = screen.getByPlaceholderText(/cinematic shot of a toy ship/i)
    await user.type(ta, "    ")
    ta.focus()
    await user.keyboard("{Control>}{Enter}{/Control}")
    expect(apiFetchMock).not.toHaveBeenCalled()
  })
})

// ── Keyboard submit ───────────────────────────────────────────────────────────

describe("ImageGenDialog - keyboard submit", () => {
  it("submits on ⌘+Enter", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue(okResponse())
    renderDialog()
    const ta = screen.getByPlaceholderText(/cinematic shot of a toy ship/i)
    await user.type(ta, "metakey go")
    await user.keyboard("{Meta>}{Enter}{/Meta}")
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1))
  })

  it("submits on Ctrl+Enter", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue(okResponse())
    renderDialog()
    const ta = screen.getByPlaceholderText(/cinematic shot of a toy ship/i)
    await user.type(ta, "ctrlkey go")
    await user.keyboard("{Control>}{Enter}{/Control}")
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1))
  })

  it("does NOT submit on a plain Enter (no modifier)", async () => {
    const user = userEvent.setup()
    renderDialog()
    const ta = screen.getByPlaceholderText(/cinematic shot of a toy ship/i)
    await user.type(ta, "plain enter{Enter}")
    expect(apiFetchMock).not.toHaveBeenCalled()
  })
})

// ── Busy state ────────────────────────────────────────────────────────────────

describe("ImageGenDialog - busy state", () => {
  it("shows Generating…, disables controls, ignores a backdrop click, and re-entrant submit", async () => {
    const user = userEvent.setup()
    // A deferred promise keeps the dialog in the busy state until we resolve it.
    let resolve!: (v: unknown) => void
    apiFetchMock.mockImplementation(() => new Promise((res) => { resolve = res }))
    const { props, container } = renderDialog()

    await user.type(screen.getByPlaceholderText(/cinematic shot of a toy ship/i), "spinner")
    await user.click(screen.getByRole("button", { name: /Generate/i }))

    // Busy label + disabled affordances.
    expect(await screen.findByText(/Generating…/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Cancel/i })).toBeDisabled()
    expect(screen.getAllByRole("combobox")[0]).toBeDisabled()
    expect(screen.getByPlaceholderText(/cinematic shot of a toy ship/i)).toBeDisabled()

    // Backdrop click is ignored while busy (the !busy && onClose guard).
    const backdrop = container.querySelector(".fixed.inset-0") as HTMLElement
    await user.click(backdrop)
    expect(props.onClose).not.toHaveBeenCalled()

    // A re-entrant keyboard submit while busy does not fire a second request.
    const ta = screen.getByPlaceholderText(/cinematic shot of a toy ship/i)
    ta.focus()
    await user.keyboard("{Meta>}{Enter}{/Meta}")
    expect(apiFetchMock).toHaveBeenCalledTimes(1)

    // Resolve → busy clears, Generate label returns.
    await act(async () => { resolve(okResponse()) })
    await waitFor(() =>
      expect(screen.queryByText(/Generating…/)).not.toBeInTheDocument(),
    )
    expect(props.onGenerated).toHaveBeenCalledTimes(1)
  })
})

// ── Error paths ───────────────────────────────────────────────────────────────

describe("ImageGenDialog - error handling", () => {
  it("renders an Error's message and releases busy", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockRejectedValue(new Error("rate limited"))
    const { props } = renderDialog()

    await user.type(screen.getByPlaceholderText(/cinematic shot of a toy ship/i), "boom")
    await user.click(screen.getByRole("button", { name: /Generate/i }))

    expect(await screen.findByText("rate limited")).toBeInTheDocument()
    expect(props.onGenerated).not.toHaveBeenCalled()
    // Busy released → Generate label is back and clickable.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Generate/i })).toBeEnabled(),
    )
  })

  it("stringifies a non-Error rejection", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockRejectedValue("plain-string-failure")
    renderDialog()

    await user.type(screen.getByPlaceholderText(/cinematic shot of a toy ship/i), "boom2")
    await user.click(screen.getByRole("button", { name: /Generate/i }))

    expect(await screen.findByText("plain-string-failure")).toBeInTheDocument()
  })

  it("lets the user retry after an error clears on the next submit", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockRejectedValueOnce(new Error("first fail")).mockResolvedValueOnce(okResponse())
    const { props } = renderDialog()

    await user.type(screen.getByPlaceholderText(/cinematic shot of a toy ship/i), "retry me")
    await user.click(screen.getByRole("button", { name: /Generate/i }))
    expect(await screen.findByText("first fail")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Generate/i }))
    await waitFor(() => expect(props.onGenerated).toHaveBeenCalledTimes(1))
    // The error banner is cleared on the (now-successful) re-submit.
    expect(screen.queryByText("first fail")).not.toBeInTheDocument()
  })
})

// ── Close affordances ─────────────────────────────────────────────────────────

describe("ImageGenDialog - close affordances", () => {
  it("closes via the X button", async () => {
    const user = userEvent.setup()
    const { props, container } = renderDialog()
    // The X button is the icon-only button in the header (first close button).
    const headerCloseBtn = within(container.querySelector(".flex.items-center.justify-between") as HTMLElement)
      .getByRole("button")
    await user.click(headerCloseBtn)
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  it("closes via the Cancel button", async () => {
    const user = userEvent.setup()
    const { props } = renderDialog()
    await user.click(screen.getByRole("button", { name: /Cancel/i }))
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  it("closes when the backdrop is clicked (not busy)", async () => {
    const user = userEvent.setup()
    const { props, container } = renderDialog()
    const backdrop = container.querySelector(".fixed.inset-0") as HTMLElement
    await user.click(backdrop)
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  it("does not close when clicking inside the panel (stopPropagation)", async () => {
    const user = userEvent.setup()
    const { props } = renderDialog()
    // Clicking the heading is an inner click; stopPropagation prevents close.
    await user.click(screen.getByRole("heading", { name: "Generate image" }))
    expect(props.onClose).not.toHaveBeenCalled()
  })
})
