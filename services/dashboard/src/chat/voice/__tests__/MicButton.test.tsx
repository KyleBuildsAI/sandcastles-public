/**
 * Coverage for MicButton - the voice-input affordance in the chat composer.
 *
 * MicButton is a small COMPONENT that delegates all the Web Speech / recorder
 * machinery to the useSpeechRecognition hook. Rather than re-stub every browser
 * API (that surface is already covered by useSpeechRecognition.test.ts), we mock
 * the sibling hook module so each test can dictate the hook's returned snapshot
 * (capability / listening / transcribing / error) and capture the start/stop/
 * reset spies plus the onResult/onFinal callbacks the component wires in. Driving
 * those callbacks proves the prop adapters (onTranscript / onFinal) forward
 * correctly.
 *
 * The component renders four mutually-exclusive shells:
 *   - hidden            → null
 *   - capability "unsupported" → a disabled MicOff button with a help title
 *   - listening / transcribing / idle → the active button (icon + title + class
 *     + aria-pressed) with an optional pulse dot and an error tooltip.
 *
 * The error tooltip is gated by a 4500ms auto-hide timer, so a couple of tests
 * use fake timers to exercise both the show and the expiry branch.
 *
 * The test lives in src/chat/voice/__tests__/, so the component is "../MicButton"
 * and the mocked hook is "../useSpeechRecognition".
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { MicButtonProps } from "../MicButton"

// ── Mock the sibling hook ─────────────────────────────────────────────────────
//
// One mutable snapshot object the hook returns; tests mutate it before render.
// We also capture the opts the component passes (language + onResult + onFinal)
// so a test can fire those callbacks and assert the prop adapters forward.

type Capability = "native" | "fallback" | "unsupported"

interface HookSnapshot {
  capability: Capability
  listening: boolean
  transcribing: boolean
  error: string | null
  start: ReturnType<typeof vi.fn>
  stop: ReturnType<typeof vi.fn>
  reset: ReturnType<typeof vi.fn>
}

interface CapturedOpts {
  language: string
  onResult: (r: { text: string; isFinal: boolean }) => void
  onFinal: (t: string) => void
}

let snapshot: HookSnapshot
let lastOpts: CapturedOpts | null

function freshSnapshot(over: Partial<HookSnapshot> = {}): HookSnapshot {
  return {
    capability: "native",
    listening: false,
    transcribing: false,
    error: null,
    start: vi.fn(),
    stop: vi.fn(),
    reset: vi.fn(),
    ...over,
  }
}

vi.mock("../useSpeechRecognition", () => ({
  useSpeechRecognition: (opts: CapturedOpts) => {
    lastOpts = opts
    return snapshot
  },
}))

// Import AFTER vi.mock so the component picks up the mocked hook.
import { MicButton } from "../MicButton"

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeProps(over: Partial<MicButtonProps> = {}) {
  const onTranscript = vi.fn()
  const onFinal = vi.fn()
  const props: MicButtonProps = {
    language: "en-US",
    onTranscript,
    onFinal,
    ...over,
  }
  return { props, onTranscript, onFinal }
}

function renderMic(over: Partial<MicButtonProps> = {}, snap: Partial<HookSnapshot> = {}) {
  snapshot = freshSnapshot(snap)
  const { props, onTranscript, onFinal } = makeProps(over)
  const result = render(<MicButton {...props} />)
  return { ...result, props, onTranscript, onFinal }
}

beforeEach(() => {
  snapshot = freshSnapshot()
  lastOpts = null
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// ── hidden / unsupported shells ───────────────────────────────────────────────

describe("MicButton - hidden", () => {
  it("renders nothing when hidden is true", () => {
    const { container } = renderMic({ hidden: true })
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })
})

describe("MicButton - unsupported capability", () => {
  it("renders a disabled MicOff button with the unsupported help title", () => {
    renderMic({}, { capability: "unsupported" })
    const button = screen.getByRole("button")
    expect(button).toBeDisabled()
    expect(button).toHaveAttribute(
      "title",
      "Voice input is not supported in this browser. Try Chrome, Edge, or Safari.",
    )
    expect(button.className).toContain("cursor-not-allowed")
    // No aria-pressed on the unsupported shell.
    expect(button).not.toHaveAttribute("aria-pressed")
  })

  it("does not react to clicks (start/stop/reset never called)", async () => {
    const user = userEvent.setup()
    renderMic({}, { capability: "unsupported" })
    await user.click(screen.getByRole("button"))
    expect(snapshot.start).not.toHaveBeenCalled()
    expect(snapshot.stop).not.toHaveBeenCalled()
    expect(snapshot.reset).not.toHaveBeenCalled()
  })
})

// ── idle shell ────────────────────────────────────────────────────────────────

describe("MicButton - idle", () => {
  it("shows the mic icon, 'Voice input' title, aria-pressed=false and no pulse dot", () => {
    renderMic()
    const button = screen.getByRole("button")
    expect(button).toHaveAttribute("title", "Voice input")
    expect(button).toHaveAttribute("aria-pressed", "false")
    expect(button).not.toBeDisabled()
    expect(button.className).toContain("hover:text-sc-text")
    // The pulse dot is only rendered while listening.
    expect(document.querySelector(".animate-pulse")).toBeNull()
    // No error tooltip in the idle/error-free state.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("respects the disabled prop", () => {
    renderMic({ disabled: true })
    expect(screen.getByRole("button")).toBeDisabled()
  })

  it("clicking calls reset() then start() (not listening → start)", async () => {
    const user = userEvent.setup()
    renderMic()
    await user.click(screen.getByRole("button"))
    expect(snapshot.reset).toHaveBeenCalledTimes(1)
    expect(snapshot.start).toHaveBeenCalledTimes(1)
    expect(snapshot.stop).not.toHaveBeenCalled()
  })

  it("forwards the language prop into the hook options", () => {
    renderMic({ language: "fr-FR" })
    expect(lastOpts?.language).toBe("fr-FR")
  })
})

// ── listening shell ───────────────────────────────────────────────────────────

describe("MicButton - listening", () => {
  it("shows the stop (square) state, 'Stop recording' title, aria-pressed=true and a pulse dot", () => {
    renderMic({}, { listening: true })
    const button = screen.getByRole("button")
    expect(button).toHaveAttribute("title", "Stop recording")
    expect(button).toHaveAttribute("aria-pressed", "true")
    expect(button.className).toContain("bg-red-500/15")
    // The pulse indicator dot is present while listening.
    expect(document.querySelector(".animate-pulse")).not.toBeNull()
  })

  it("clicking while listening calls reset() then stop() (not start)", async () => {
    const user = userEvent.setup()
    renderMic({}, { listening: true })
    await user.click(screen.getByRole("button"))
    expect(snapshot.reset).toHaveBeenCalledTimes(1)
    expect(snapshot.stop).toHaveBeenCalledTimes(1)
    expect(snapshot.start).not.toHaveBeenCalled()
  })

  it("is clickable (not disabled) while listening", () => {
    renderMic({}, { listening: true })
    expect(screen.getByRole("button")).not.toBeDisabled()
  })
})

// ── transcribing shell ────────────────────────────────────────────────────────

describe("MicButton - transcribing", () => {
  it("shows the spinner, 'Transcribing…' title and is disabled (no pulse dot)", () => {
    renderMic({}, { transcribing: true })
    const button = screen.getByRole("button")
    expect(button).toHaveAttribute("title", "Transcribing…")
    expect(button).toBeDisabled()
    expect(button.className).toContain("text-sc-muted")
    expect(document.querySelector(".animate-spin")).not.toBeNull()
    // Not listening → no pulse dot.
    expect(document.querySelector(".animate-pulse")).toBeNull()
  })

  it("stays disabled even when the disabled prop is false (transcribing wins)", () => {
    renderMic({ disabled: false }, { transcribing: true })
    expect(screen.getByRole("button")).toBeDisabled()
  })
})

// ── transcript / final adapters (driving the captured hook callbacks) ──────────

describe("MicButton - callback adapters", () => {
  it("forwards onResult to onTranscript with text + isFinal", () => {
    const { onTranscript } = renderMic()
    act(() => {
      lastOpts?.onResult({ text: "hello world", isFinal: false })
    })
    act(() => {
      lastOpts?.onResult({ text: "hello world done", isFinal: true })
    })
    expect(onTranscript).toHaveBeenNthCalledWith(1, "hello world", false)
    expect(onTranscript).toHaveBeenNthCalledWith(2, "hello world done", true)
  })

  it("forwards onFinal to the onFinal prop when provided", () => {
    const { onFinal } = renderMic()
    act(() => {
      lastOpts?.onFinal("the final transcript")
    })
    expect(onFinal).toHaveBeenCalledWith("the final transcript")
  })

  it("does not throw when the onFinal prop is omitted (optional-chaining guard)", () => {
    // Render without an onFinal prop so the component's `onFinal?.(t)` runs the
    // undefined branch.
    snapshot = freshSnapshot()
    render(<MicButton language="en-US" onTranscript={vi.fn()} />)
    expect(() => act(() => lastOpts?.onFinal("ignored"))).not.toThrow()
  })
})

// ── error tooltip + 4500ms auto-hide timer ─────────────────────────────────────

describe("MicButton - error tooltip", () => {
  it("renders the error tooltip (role=alert) with the message text when an error is present", () => {
    renderMic({}, { error: "Microphone permission denied." })
    const alert = screen.getByRole("alert")
    expect(alert).toBeInTheDocument()
    expect(alert).toHaveTextContent("Microphone permission denied.")
  })

  it("hides the error after the 4500ms timer elapses", () => {
    vi.useFakeTimers()
    renderMic({}, { error: "boom" })
    expect(screen.getByRole("alert")).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(4500)
    })
    // Timer flips showError=false → tooltip unmounts even though error stays set.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("keeps the tooltip visible just before the timer elapses", () => {
    vi.useFakeTimers()
    renderMic({}, { error: "still here" })
    act(() => {
      vi.advanceTimersByTime(4499)
    })
    expect(screen.getByRole("alert")).toBeInTheDocument()
  })

  it("does not render a tooltip when there is no error", () => {
    renderMic({}, { error: null })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("clears the previous timer and re-shows when the error changes", () => {
    vi.useFakeTimers()
    snapshot = freshSnapshot({ error: "first" })
    const { rerender } = render(<MicButton language="en-US" onTranscript={vi.fn()} onFinal={vi.fn()} />)
    expect(screen.getByRole("alert")).toHaveTextContent("first")

    // Advance partway, then swap in a new error → effect re-runs, clears the old
    // timer and starts a fresh 4500ms window with the new message.
    act(() => {
      vi.advanceTimersByTime(2000)
    })
    snapshot = freshSnapshot({ error: "second" })
    rerender(<MicButton language="en-US" onTranscript={vi.fn()} onFinal={vi.fn()} />)
    expect(screen.getByRole("alert")).toHaveTextContent("second")

    // The remaining time from the first window must not hide the new tooltip.
    act(() => {
      vi.advanceTimersByTime(2500)
    })
    expect(screen.getByRole("alert")).toBeInTheDocument()

    // A full fresh window does expire it.
    act(() => {
      vi.advanceTimersByTime(2000)
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("hides the tooltip when the error clears back to null on a re-render", () => {
    snapshot = freshSnapshot({ error: "transient" })
    const { rerender } = render(<MicButton language="en-US" onTranscript={vi.fn()} onFinal={vi.fn()} />)
    expect(screen.getByRole("alert")).toBeInTheDocument()

    snapshot = freshSnapshot({ error: null })
    rerender(<MicButton language="en-US" onTranscript={vi.fn()} onFinal={vi.fn()} />)
    // The effect's `if (!error) { setShowError(false); return }` branch runs.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("tears down the timer on unmount without firing setState", () => {
    vi.useFakeTimers()
    const { unmount } = renderMic({}, { error: "leak check" })
    unmount()
    // No "update on unmounted component" warning should surface; advancing past
    // the window must be a no-op.
    expect(() => act(() => vi.advanceTimersByTime(5000))).not.toThrow()
  })
})
