/**
 * SandyOverlay - React component coverage.
 *
 * SandyOverlay is the full-screen Sandy voice/chat overlay. It owns a large
 * amount of branching state: provider/model/style selectors (each persisted to
 * localStorage), the ready chime, the full-screen wave reveal, a chat-bubble
 * turn history fed from the voice hook's streaming text, a deep-task WebSocket
 * subscription (task_complete / task_failed / narrate), pointer-driven
 * tap-vs-hold gesture handling, mute, escape-to-close, auto-scroll + jump
 * pill, and the inline ChatBubble / TaskTile / NarrationLine / DebugRail /
 * ChatHistoryRail subcomponents.
 *
 * Strategy:
 *   - Mock the sole voice seam (useSandyProvider) with a controllable `voice`
 *     object so each test can pin state / visual / streaming text and drive
 *     every render branch. The mock also re-exports SandyMenu's named
 *     constants (SANDY_VISUAL_MODELS, SANDY_VOICE_MODELS, SANDY_DEFAULT_MODELS)
 *     consumed at the top of the module.
 *   - Mock useIsMobile so layout (desktop 1/2/3-column vs mobile) is pinned.
 *   - Stub the heavy / canvas / svg children (SandyCircle, SandyInputWave,
 *     SandyDebugHUD, SandyArtifactPanel, SandyArtifactStage, SandyWaveReveal)
 *     and SandyMenu - the menu stub exposes every callback as a button so the
 *     overlay's toggle handlers fire. The inline subcomponents stay REAL
 *     (they live in SandyOverlay.tsx, so rendering them is free coverage).
 *   - Stub WebSocket + fetch so the deep-task subscription and provider /
 *     conversation fetches run their real handlers against controllable I/O.
 *   - Stub AudioContext + SpeechSynthesisUtterance so the chimes / ocean wave /
 *     narration TTS run without a real audio backend.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within, waitFor, act, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createRef, type MutableRefObject } from "react"

// ── Controllable voice object ───────────────────────────────────────────────
// useSandyProvider returns the same surface as useSandyVoice. We back it with a
// plain mutable object so a test can flip fields then rerender to exercise the
// state-dependent branches.
type VoiceState = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error"

interface FakeVoice {
  state: VoiceState
  userText: string
  assistantText: string
  error: string | null
  thinking: { exposed: boolean; text: string; source: string } | null
  intent: string | null
  visual: { format: "html" | "markdown" | "svg"; content: string } | null
  visualMeta: { model?: string; latencyMs?: number } | null
  visualLayerStatus: unknown
  levelsRef: MutableRefObject<{ levels: { micRms: number; playbackLevel: number } }>
  telemetryRef: MutableRefObject<unknown>
  eventsRef: MutableRefObject<unknown[]>
  clearVisual: ReturnType<typeof vi.fn>
  connect: ReturnType<typeof vi.fn>
  disconnect: ReturnType<typeof vi.fn>
  sendText: ReturnType<typeof vi.fn>
  setHolding: ReturnType<typeof vi.fn>
  setMuted: ReturnType<typeof vi.fn>
}

function makeVoice(over: Partial<FakeVoice> = {}): FakeVoice {
  return {
    state: "idle",
    userText: "",
    assistantText: "",
    error: null,
    thinking: null,
    intent: null,
    visual: null,
    visualMeta: null,
    visualLayerStatus: null,
    levelsRef: { current: { levels: { micRms: 0, playbackLevel: 0 } } },
    telemetryRef: { current: {} },
    eventsRef: { current: [] },
    clearVisual: vi.fn(),
    connect: vi.fn(async () => undefined),
    disconnect: vi.fn(),
    sendText: vi.fn(),
    setHolding: vi.fn(),
    setMuted: vi.fn(),
    ...over,
  }
}

let voice: FakeVoice
const useSandyProviderMock = vi.fn(() => voice)

vi.mock("../../../chat/voice/useSandyProvider", () => ({
  useSandyProvider: (...args: unknown[]) => useSandyProviderMock(...args),
}))

// ── Mobile / desktop layout switch ──────────────────────────────────────────
let isMobileValue = false
vi.mock("../../../hooks/useIsMobile", () => ({
  useIsMobile: () => isMobileValue,
}))

// ── Heavy / canvas / svg children → light stubs ─────────────────────────────
vi.mock("../../../chat/voice/SandyCircle", () => ({
  default: ({ state }: { state: string }) => <div data-testid="sandy-circle">circle:{state}</div>,
}))
vi.mock("../../../chat/voice/SandyInputWave", () => ({
  default: () => <div data-testid="sandy-input-wave" />,
}))
vi.mock("../../../chat/voice/SandyDebugHUD", () => ({
  default: ({ state }: { state: string }) => <div data-testid="sandy-debug-hud">hud:{state}</div>,
}))
vi.mock("../../../chat/voice/SandyArtifactPanel", () => ({
  default: ({ visual, onDismiss }: { visual: unknown; onDismiss?: () => void }) =>
    visual ? (
      <div data-testid="sandy-artifact-panel">
        artifact
        <button type="button" onClick={() => onDismiss?.()}>dismiss-panel</button>
      </div>
    ) : null,
}))
vi.mock("../../../chat/voice/SandyArtifactStage", () => ({
  default: ({ style }: { style: string }) => <div data-testid="sandy-artifact-stage">stage:{style}</div>,
}))
vi.mock("../../../chat/voice/SandyWaveReveal", () => ({
  default: ({ onDone }: { onDone: () => void }) => (
    <div data-testid="sandy-wave-reveal">
      <button type="button" onClick={onDone}>wave-done</button>
    </div>
  ),
}))

// SandyMenu stub - exposes every overlay callback as a button so the toggle /
// selector handlers fire, AND re-exports the named constants the overlay reads.
vi.mock("../../../chat/voice/SandyMenu", async () => {
  return {
    SANDY_VOICE_MODELS: ["voice-model-a", "voice-model-b"] as const,
    SANDY_VISUAL_MODELS: [
      { id: "claude-haiku", label: "Claude Haiku" },
      { id: "gemini-3.5-flash", label: "Gemini Flash" },
    ] as const,
    SANDY_DEFAULT_MODELS: [
      { id: "gemini-live", label: "Gemini Live" },
      { id: "webspeech", label: "Web Speech" },
    ],
    default: (props: Record<string, (...a: unknown[]) => void> & { open: boolean }) =>
      props.open ? (
        <div data-testid="sandy-menu" role="menu">
          <button type="button" onClick={() => props.onClose()}>menu-close</button>
          <button type="button" onClick={() => props.onToggleDebugMode()}>toggle-debug</button>
          <button type="button" onClick={() => props.onToggleShowTranscript()}>toggle-transcript</button>
          <button type="button" onClick={() => props.onToggleReadyChime()}>toggle-chime</button>
          <button type="button" onClick={() => props.onToggleShowHistory()}>toggle-history</button>
          <button type="button" onClick={() => props.onToggleWaveSound()}>toggle-wave</button>
          <button type="button" onClick={() => props.onSetProvider("webspeech")}>set-provider</button>
          <button type="button" onClick={() => props.onSetVoiceModel("voice-model-b")}>set-voice-model</button>
          <button type="button" onClick={() => props.onSetVisualModel("gemini-3.5-flash")}>set-visual-model</button>
          <button type="button" onClick={() => props.onSetCircleStyle("aurora-flow")}>set-circle-style</button>
          <button type="button" onClick={() => props.onSetVisualStyle("glass-overlay")}>set-visual-style</button>
          <button type="button" onClick={() => props.onSetTheme("blue")}>set-theme</button>
          <button type="button" onClick={() => void props.onTestGreeting()}>test-greeting</button>
          <button type="button" onClick={() => props.onExit()}>menu-exit</button>
        </div>
      ) : null,
  }
})

import SandyOverlay from "../SandyOverlay"

// ── Controllable WebSocket ──────────────────────────────────────────────────
// Captures the most-recently-constructed instance so a test can drive onopen /
// onmessage for the deep-task subscription branches.
class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  url: string
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []
  closed = false
  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
  }
  send(data: string) { this.sent.push(data) }
  close() { this.closed = true }
  static last(): FakeWebSocket | undefined { return FakeWebSocket.instances.at(-1) }
}

// ── Stubbed Web Audio + Web Speech ──────────────────────────────────────────
function installAudioStubs() {
  const node = () => ({
    type: "",
    frequency: { value: 0, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
    Q: { value: 0 },
    gain: { value: 0, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
    connect: vi.fn(function (this: unknown, next: unknown) { return next }),
    start: vi.fn(),
    stop: vi.fn(),
  })
  class FakeAudioContext {
    currentTime = 0
    sampleRate = 48000
    destination = {}
    createOscillator() { return node() }
    createGain() { return node() }
    createBiquadFilter() { return node() }
    createBufferSource() { return node() }
    createBuffer() { return { getChannelData: () => new Float32Array(8) } }
    close() { return Promise.resolve() }
  }
  ;(window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext as unknown
  ;(window as unknown as { webkitAudioContext: unknown }).webkitAudioContext = FakeAudioContext as unknown
}

let speakCalls: string[]
function installSpeechStubs() {
  speakCalls = []
  ;(window as unknown as { SpeechSynthesisUtterance: unknown }).SpeechSynthesisUtterance =
    function (this: { text: string; rate: number; volume: number }, text: string) {
      this.text = text
      this.rate = 1
      this.volume = 1
    } as unknown
  ;(window as unknown as { speechSynthesis: unknown }).speechSynthesis = {
    speaking: false,
    speak: vi.fn((u: { text: string }) => { speakCalls.push(u.text) }),
    cancel: vi.fn(),
  }
}

// ── Suite-wide setup ────────────────────────────────────────────────────────
const realWebSocket = globalThis.WebSocket
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  voice = makeVoice()
  isMobileValue = false
  useSandyProviderMock.mockClear()
  FakeWebSocket.instances = []
  localStorage.clear()
  localStorage.setItem("sandcastles_token", "tok-123")
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket as unknown
  // jsdom doesn't implement Element.scrollTo - the overlay's scrollToLatest
  // calls it on the conversation pane.
  if (!Element.prototype.scrollTo) {
    Element.prototype.scrollTo = (() => {}) as typeof Element.prototype.scrollTo
  }
  installAudioStubs()
  installSpeechStubs()
  fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ providers: [], conversations: [], messages: [] }),
  }))
  vi.stubGlobal("fetch", fetchMock)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = realWebSocket
})

function renderOverlay(onClose = vi.fn()) {
  const utils = render(<SandyOverlay onClose={onClose} />)
  return { onClose, ...utils }
}

// ── Basic render + header ────────────────────────────────────────────────────
describe("SandyOverlay - header & chrome", () => {
  it("renders the dialog, the circle, and the provider label", () => {
    renderOverlay()
    expect(screen.getByRole("dialog", { name: "Sandy" })).toBeInTheDocument()
    expect(screen.getByTestId("sandy-circle")).toHaveTextContent("circle:idle")
    expect(screen.getByText(/Sandy ·/)).toHaveTextContent("gemini-live")
    // Idle empty-state hint.
    expect(screen.getByText("Tap the circle to start a conversation.")).toBeInTheDocument()
    // Idle state label.
    expect(screen.getByText("Tap to talk")).toBeInTheDocument()
  })

  it("opens the menu and closes it again", async () => {
    const user = userEvent.setup()
    renderOverlay()
    expect(screen.queryByTestId("sandy-menu")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Sandy menu" }))
    expect(screen.getByTestId("sandy-menu")).toBeInTheDocument()
    await user.click(screen.getByText("menu-close"))
    expect(screen.queryByTestId("sandy-menu")).not.toBeInTheDocument()
  })

  it("close X disconnects the voice session and calls onClose", async () => {
    const user = userEvent.setup()
    const { onClose } = renderOverlay()
    await user.click(screen.getByRole("button", { name: "Close Sandy" }))
    expect(voice.disconnect).toHaveBeenCalledWith("close-x")
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})

// ── State-dependent rendering ────────────────────────────────────────────────
describe("SandyOverlay - voice state branches", () => {
  it("shows the thinking subtitle when thinking", () => {
    voice = makeVoice({ state: "thinking" })
    renderOverlay()
    expect(screen.getByText("Thinking…")).toBeInTheDocument()
    expect(screen.getByText("Working on it - this may take a few seconds")).toBeInTheDocument()
  })

  it("shows the error banner and error state label", () => {
    voice = makeVoice({ state: "error", error: "mic blew up" })
    renderOverlay()
    expect(screen.getByRole("alert")).toHaveTextContent("mic blew up")
    // state label uses voice.error for the "error" key.
    expect(screen.getAllByText("mic blew up").length).toBeGreaterThanOrEqual(1)
  })

  it("active session shows stop affordance, mute button, and 'Tap circle to stop' hint", () => {
    voice = makeVoice({ state: "listening" })
    renderOverlay()
    expect(screen.getByText("Listening")).toBeInTheDocument()
    expect(screen.getByText("Tap circle to stop")).toBeInTheDocument()
    expect(screen.getByRole("switch", { name: "Mute microphone" })).toBeInTheDocument()
    // Active empty transcript hint reads "Listening…".
    expect(screen.getByText("Listening…")).toBeInTheDocument()
  })

  it("debug indicator appears in the header only when debug mode is on", async () => {
    const user = userEvent.setup()
    renderOverlay()
    expect(screen.queryByText("· debug")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Sandy menu" }))
    await user.click(screen.getByText("toggle-debug"))
    expect(screen.getByText("· debug")).toBeInTheDocument()
  })
})

// ── Mute toggle ──────────────────────────────────────────────────────────────
describe("SandyOverlay - mute", () => {
  it("toggling mute flips the switch and calls voice.setMuted", async () => {
    const user = userEvent.setup()
    voice = makeVoice({ state: "listening" })
    renderOverlay()
    const muteBtn = screen.getByRole("switch", { name: "Mute microphone" })
    expect(muteBtn).toHaveAttribute("aria-checked", "false")
    await user.click(muteBtn)
    expect(voice.setMuted).toHaveBeenCalledWith(true)
    expect(screen.getByRole("switch", { name: "Unmute microphone" })).toHaveAttribute("aria-checked", "true")
  })
})

// ── Menu toggles persist to localStorage ─────────────────────────────────────
describe("SandyOverlay - menu toggles + persistence", () => {
  it("toggles transcript, chime, history, wave and persists each to localStorage", async () => {
    const user = userEvent.setup()
    renderOverlay()
    await user.click(screen.getByRole("button", { name: "Sandy menu" }))

    // Transcript starts ON (default true) → toggling hides the bubble pane.
    expect(screen.getByText("Tap the circle to start a conversation.")).toBeInTheDocument()
    await user.click(screen.getByText("toggle-transcript"))
    expect(localStorage.getItem("sandy-show-transcript")).toBe("0")
    expect(screen.queryByText("Tap the circle to start a conversation.")).not.toBeInTheDocument()

    await user.click(screen.getByText("toggle-chime"))
    expect(localStorage.getItem("sandy-ready-chime")).toBe("0")

    await user.click(screen.getByText("toggle-history"))
    expect(localStorage.getItem("sandy-show-history")).toBe("1")

    await user.click(screen.getByText("toggle-wave"))
    expect(localStorage.getItem("sandy-wave-sound")).toBe("0")
  })

  it("provider / model / style selectors persist their values", async () => {
    const user = userEvent.setup()
    renderOverlay()
    await user.click(screen.getByRole("button", { name: "Sandy menu" }))

    await user.click(screen.getByText("set-provider"))
    expect(localStorage.getItem("sandy-provider")).toBe("webspeech")
    // header reflects the new provider
    expect(screen.getByText(/Sandy ·/)).toHaveTextContent("webspeech")

    await user.click(screen.getByText("set-voice-model"))
    expect(localStorage.getItem("sandy-voice-model")).toBe("voice-model-b")

    await user.click(screen.getByText("set-visual-model"))
    expect(localStorage.getItem("sandy-visual-model")).toBe("gemini-3.5-flash")

    await user.click(screen.getByText("set-circle-style"))
    expect(localStorage.getItem("sandy-circle-style")).toBe("aurora-flow")

    await user.click(screen.getByText("set-visual-style"))
    expect(localStorage.getItem("sandy-visual-style")).toBe("glass-overlay")

    await user.click(screen.getByText("set-theme"))
    expect(localStorage.getItem("sandy-theme")).toBe("blue")
  })

  it("menu-exit disconnects and closes", async () => {
    const user = userEvent.setup()
    const { onClose } = renderOverlay()
    await user.click(screen.getByRole("button", { name: "Sandy menu" }))
    await user.click(screen.getByText("menu-exit"))
    expect(voice.disconnect).toHaveBeenCalledWith("exit-menu")
    expect(onClose).toHaveBeenCalled()
  })

  it("debug mode toggle persists '1' and renders the debug rail (desktop)", async () => {
    const user = userEvent.setup()
    renderOverlay()
    await user.click(screen.getByRole("button", { name: "Sandy menu" }))
    await user.click(screen.getByText("toggle-debug"))
    expect(localStorage.getItem("sandy-debug-mode")).toBe("1")
    // twoColumn (desktop + debug) renders the DebugRail aside.
    expect(screen.getByRole("region", { name: "Sandy debug rail" })).toBeInTheDocument()
    expect(screen.getByTestId("sandy-debug-hud")).toBeInTheDocument()
  })
})

// ── localStorage hydration of initial state ──────────────────────────────────
describe("SandyOverlay - persisted state hydration", () => {
  it("hydrates provider / models / styles / toggles from localStorage", () => {
    localStorage.setItem("sandy-provider", "webspeech")
    localStorage.setItem("sandy-visual-model", "gemini-3.5-flash")
    localStorage.setItem("sandy-circle-style", "spectrum-ring")
    localStorage.setItem("sandy-visual-style", "ambient-bleed")
    localStorage.setItem("sandy-voice-model", "voice-model-b")
    localStorage.setItem("sandy-debug-mode", "1")
    localStorage.setItem("sandy-show-transcript", "0")
    localStorage.setItem("sandy-show-history", "1")
    voice = makeVoice({ visual: { format: "html", content: "<b>x</b>" } })
    renderOverlay()
    expect(screen.getByText(/Sandy ·/)).toHaveTextContent("webspeech")
    // ambient-bleed (non-standardized) renders SandyArtifactStage instead of the panel.
    expect(screen.getByTestId("sandy-artifact-stage")).toHaveTextContent("stage:ambient-bleed")
  })

  it("falls back to defaults when stored values are invalid", () => {
    localStorage.setItem("sandy-provider", "not-a-provider")
    localStorage.setItem("sandy-visual-model", "bogus")
    localStorage.setItem("sandy-circle-style", "bogus")
    localStorage.setItem("sandy-visual-style", "bogus")
    localStorage.setItem("sandy-voice-model", "bogus")
    renderOverlay()
    expect(screen.getByText(/Sandy ·/)).toHaveTextContent("gemini-live")
  })
})

// ── Artifact panel + full-screen wave reveal ─────────────────────────────────
describe("SandyOverlay - artifact + wave reveal", () => {
  it("renders the standardized artifact panel and fires the wave reveal on a new artifact", async () => {
    voice = makeVoice({ visual: { format: "html", content: "<h1>hello world</h1>" } })
    renderOverlay()
    expect(screen.getByTestId("sandy-artifact-panel")).toBeInTheDocument()
    // A new artifact signature mounts the full-screen wave reveal.
    expect(screen.getByTestId("sandy-wave-reveal")).toBeInTheDocument()
    // onDone unmounts it.
    await userEvent.setup().click(screen.getByText("wave-done"))
    expect(screen.queryByTestId("sandy-wave-reveal")).not.toBeInTheDocument()
  })

  it("skips the wave reveal under prefers-reduced-motion", () => {
    const mm = vi.spyOn(window, "matchMedia").mockImplementation(((q: string) => ({
      matches: true, media: q, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia)
    voice = makeVoice({ visual: { format: "html", content: "<p>reduced</p>" } })
    renderOverlay()
    expect(screen.queryByTestId("sandy-wave-reveal")).not.toBeInTheDocument()
    mm.mockRestore()
  })
})

// ── Streaming text → chat bubbles ────────────────────────────────────────────
describe("SandyOverlay - streaming turn history", () => {
  it("renders live partial bubbles for in-flight user + assistant text", () => {
    voice = makeVoice({ state: "listening", userText: "hi there", assistantText: "hello back" })
    renderOverlay()
    expect(screen.getByText("hi there")).toBeInTheDocument()
    expect(screen.getByText("hello back")).toBeInTheDocument()
    // pending bubbles carry the "You · …" / "Sandy · …" labels.
    expect(screen.getByText("You · …")).toBeInTheDocument()
    expect(screen.getByText("Sandy · …")).toBeInTheDocument()
  })

  it("commits a completed turn into the bubble history on the non-empty → empty transition", () => {
    voice = makeVoice({ state: "listening", userText: "first utterance" })
    const { rerender } = render(<SandyOverlay onClose={vi.fn()} />)
    expect(screen.getByText("first utterance")).toBeInTheDocument()
    // Final reset to "" flushes "first utterance" into a committed bubble.
    voice.userText = ""
    rerender(<SandyOverlay onClose={vi.fn()} />)
    const committed = screen.getByText("first utterance")
    expect(committed).toBeInTheDocument()
    // Committed bubble is no longer pending → label has no trailing "· …".
    expect(screen.getByText("You")).toBeInTheDocument()
  })

  it("clears the turn history when a new session starts (state → connecting)", () => {
    voice = makeVoice({ state: "listening", userText: "old turn" })
    const { rerender } = render(<SandyOverlay onClose={vi.fn()} />)
    voice.userText = ""
    rerender(<SandyOverlay onClose={vi.fn()} />)
    expect(screen.getByText("old turn")).toBeInTheDocument()
    // New session → history wiped.
    voice.state = "connecting"
    rerender(<SandyOverlay onClose={vi.fn()} />)
    expect(screen.queryByText("old turn")).not.toBeInTheDocument()
  })
})

// ── Pointer gesture handling (tap vs hold) ───────────────────────────────────
describe("SandyOverlay - pointer gestures", () => {
  function circleButton() {
    return screen.getByRole("button", { name: /Sandy voice session/ })
  }

  it("tap from idle connects (connect fired on pointerdown)", () => {
    renderOverlay()
    const btn = circleButton()
    fireEvent.pointerDown(btn, { button: 0, pointerId: 1 })
    expect(voice.connect).toHaveBeenCalledTimes(1)
    // gemini-live → model arg threaded.
    expect(voice.connect).toHaveBeenCalledWith({ model: expect.any(String) })
    fireEvent.pointerUp(btn, { pointerId: 1 })
    // Quick tap from idle does not disconnect.
    expect(voice.disconnect).not.toHaveBeenCalled()
  })

  it("tap on an active session disconnects with 'user-tap'", () => {
    voice = makeVoice({ state: "listening" })
    renderOverlay()
    const btn = circleButton()
    fireEvent.pointerDown(btn, { button: 0, pointerId: 2 })
    // already active → connect NOT called on down.
    expect(voice.connect).not.toHaveBeenCalled()
    fireEvent.pointerUp(btn, { pointerId: 2 })
    expect(voice.disconnect).toHaveBeenCalledWith("user-tap")
  })

  it("a sustained hold promotes to hold-mode, shows the hold UI, and flushes on release", () => {
    vi.useFakeTimers()
    try {
      voice = makeVoice({ state: "listening" })
      render(<SandyOverlay onClose={vi.fn()} />)
      const btn = screen.getByRole("button", { name: /Sandy voice session/ })
      fireEvent.pointerDown(btn, { button: 0, pointerId: 3 })
      // advance past the 300ms hold threshold
      act(() => { vi.advanceTimersByTime(350) })
      expect(voice.setHolding).toHaveBeenCalledWith(true)
      // hold caption is shown
      expect(screen.getByText("Hold to keep listening - release to send")).toBeInTheDocument()
      fireEvent.pointerUp(btn, { pointerId: 3 })
      expect(voice.setHolding).toHaveBeenLastCalledWith(false)
      // Hold release does NOT disconnect.
      expect(voice.disconnect).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it("pointercancel mid-hold exits hold-mode without disconnecting", () => {
    vi.useFakeTimers()
    try {
      voice = makeVoice({ state: "listening" })
      render(<SandyOverlay onClose={vi.fn()} />)
      const btn = screen.getByRole("button", { name: /Sandy voice session/ })
      fireEvent.pointerDown(btn, { button: 0, pointerId: 4 })
      act(() => { vi.advanceTimersByTime(350) })
      expect(voice.setHolding).toHaveBeenCalledWith(true)
      fireEvent.pointerCancel(btn, { pointerId: 4 })
      expect(voice.setHolding).toHaveBeenLastCalledWith(false)
      expect(voice.disconnect).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it("ignores a non-primary (right) button press", () => {
    renderOverlay()
    const btn = circleButton()
    fireEvent.pointerDown(btn, { button: 2, pointerId: 5 })
    expect(voice.connect).not.toHaveBeenCalled()
  })

  it("ignores a second pointer while one is already tracked", () => {
    renderOverlay()
    const btn = circleButton()
    fireEvent.pointerDown(btn, { button: 0, pointerId: 6 })
    expect(voice.connect).toHaveBeenCalledTimes(1)
    fireEvent.pointerDown(btn, { button: 0, pointerId: 7 })
    // second pointer ignored → still one connect
    expect(voice.connect).toHaveBeenCalledTimes(1)
  })
})

// ── Escape key ───────────────────────────────────────────────────────────────
describe("SandyOverlay - escape key", () => {
  it("Escape disconnects and closes when the menu is closed", () => {
    const { onClose } = renderOverlay()
    fireEvent.keyDown(window, { key: "Escape" })
    expect(voice.disconnect).toHaveBeenCalledWith("escape-key")
    expect(onClose).toHaveBeenCalled()
  })

  it("Escape is swallowed by the overlay handler when the menu is open", async () => {
    const user = userEvent.setup()
    const { onClose } = renderOverlay()
    await user.click(screen.getByRole("button", { name: "Sandy menu" }))
    onClose.mockClear()
    voice.disconnect.mockClear()
    fireEvent.keyDown(window, { key: "Escape" })
    expect(voice.disconnect).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it("restores document.body overflow on unmount", () => {
    const { unmount } = renderOverlay()
    expect(document.body.style.overflow).toBe("hidden")
    unmount()
    expect(document.body.style.overflow).not.toBe("hidden")
  })
})

// ── Test-greeting menu action ────────────────────────────────────────────────
describe("SandyOverlay - test greeting", () => {
  it("connects when idle then sends the canned greeting once active", async () => {
    const user = userEvent.setup()
    // start idle; connect() flips state to listening so the wait loop exits.
    voice = makeVoice({
      state: "idle",
      connect: vi.fn(async () => { voice.state = "listening" }),
    })
    renderOverlay()
    await user.click(screen.getByRole("button", { name: "Sandy menu" }))
    await user.click(screen.getByText("test-greeting"))
    await waitFor(() => expect(voice.sendText).toHaveBeenCalledWith("Hi! Sandy here - testing audio output."))
    expect(voice.connect).toHaveBeenCalled()
  })
})

// ── Deep-task WebSocket subscription ─────────────────────────────────────────
describe("SandyOverlay - deep-task WS subscription", () => {
  function emit(msg: unknown) {
    const ws = FakeWebSocket.last()
    act(() => { ws?.onmessage?.({ data: JSON.stringify(msg) }) })
  }

  it("opens a WS and sends the auth frame when a token is present", () => {
    renderOverlay()
    const ws = FakeWebSocket.last()
    expect(ws).toBeDefined()
    act(() => { ws?.onopen?.() })
    expect(ws?.sent[0]).toContain("auth")
    expect(ws?.sent[0]).toContain("tok-123")
  })

  it("does not open a WS when no token is stored", () => {
    localStorage.removeItem("sandcastles_token")
    renderOverlay()
    expect(FakeWebSocket.instances.length).toBe(0)
  })

  it("appends a planning tile on task_started and upgrades it on task_complete", async () => {
    // Pipeline path fires onTaskStarted via the opts passed to useSandyProvider.
    renderOverlay()
    const opts = useSandyProviderMock.mock.calls[0][1] as {
      onTaskStarted: (i: { task_id: string; summary: string; conversation_id: string }) => void
    }
    act(() => { opts.onTaskStarted({ task_id: "task-abcdef12", summary: "Research the thing", conversation_id: "c1" }) })
    // planning tile rendered (summary appears as both the summary line and the
    // planning-state detail, so query the region not the text).
    expect(screen.getByText("⏳ Task started")).toBeInTheDocument()
    expect(screen.getByRole("region", { name: /Task started: Research the thing/ })).toBeInTheDocument()

    // WS task_complete upgrades the existing tile in place.
    emit({ type: "task_complete", task_id: "task-abcdef12", data: { result_preview: "Found the answer" } })
    await waitFor(() => expect(screen.getByText("✅ Task complete")).toBeInTheDocument())
    expect(screen.getByText("Found the answer")).toBeInTheDocument()
  })

  it("upgrades a known tile to failed on task_failed", async () => {
    renderOverlay()
    const opts = useSandyProviderMock.mock.calls[0][1] as {
      onTaskStarted: (i: { task_id: string; summary: string; conversation_id: string }) => void
    }
    act(() => { opts.onTaskStarted({ task_id: "task-fail0001", summary: "Risky job", conversation_id: "c1" }) })
    emit({ type: "task_failed", task_id: "task-fail0001", data: { error: "boom went the job" } })
    await waitFor(() => expect(screen.getByText("❌ Task failed")).toBeInTheDocument())
    expect(screen.getByText("boom went the job")).toBeInTheDocument()
  })

  it("renders a narration line and speaks it via Web Speech on a narrate frame", async () => {
    renderOverlay()
    emit({ type: "narrate", data: { text: "Working on your request", priority: "high" } })
    await waitFor(() => expect(screen.getByRole("status", { name: "Sandy narration" })).toBeInTheDocument())
    expect(screen.getByText(/Working on your request/)).toBeInTheDocument()
    // High-priority narration is spoken.
    expect(speakCalls).toContain("Working on your request")
  })

  it("ignores malformed WS frames without throwing", () => {
    renderOverlay()
    const ws = FakeWebSocket.last()
    expect(() => act(() => { ws?.onmessage?.({ data: "not json" }) })).not.toThrow()
    // unknown type is ignored
    expect(() => emit({ type: "totally-unknown" })).not.toThrow()
  })

  it("closes the WS on unmount", () => {
    const { unmount } = renderOverlay()
    const ws = FakeWebSocket.last()
    unmount()
    expect(ws?.closed).toBe(true)
  })
})

// ── TaskTile expand / approval (inline subcomponent) ─────────────────────────
describe("SandyOverlay - TaskTile interactions", () => {
  it("shows a 'Show full result' toggle for long results and expands on click", async () => {
    const user = userEvent.setup()
    renderOverlay()
    const opts = useSandyProviderMock.mock.calls[0][1] as {
      onTaskStarted: (i: { task_id: string; summary: string; conversation_id: string }) => void
    }
    act(() => { opts.onTaskStarted({ task_id: "task-longres", summary: "Long one", conversation_id: "c1" }) })
    const longPreview = "x".repeat(300)
    act(() => {
      FakeWebSocket.last()?.onmessage?.({
        data: JSON.stringify({ type: "task_complete", task_id: "task-longres", data: { result_preview: longPreview } }),
      })
    })
    const showMore = await screen.findByRole("button", { name: "Show full result" })
    await user.click(showMore)
    expect(screen.getByRole("button", { name: "Show less" })).toBeInTheDocument()
  })
})

// ── Chat history rail (desktop, opt-in) ──────────────────────────────────────
describe("SandyOverlay - chat history rail", () => {
  it("renders the loading then populated conversation list and switches on pick", async () => {
    const user = userEvent.setup()
    fetchMock.mockImplementation(async (url: string) => {
      // Order matters: the per-conversation messages URL also contains
      // "/v1/conversations", so match the more specific "/messages" first.
      if (String(url).includes("/messages")) {
        return { ok: true, status: 200, json: async () => ({ messages: [
          { role: "user", content: "loaded user line" },
          { role: "assistant", content: "loaded assistant line" },
        ] }) }
      }
      if (String(url).includes("/v1/conversations")) {
        return { ok: true, status: 200, json: async () => ({ conversations: [
          { id: "conv-1", title: "Morning chat", updated_at: new Date().toISOString() },
        ] }) }
      }
      return { ok: true, status: 200, json: async () => ({ providers: [] }) }
    })
    localStorage.setItem("sandy-show-history", "1")
    renderOverlay()
    expect(screen.getByRole("region", { name: "Sandy chat history" })).toBeInTheDocument()
    // After the fetch resolves, the row renders.
    const row = await screen.findByTitle("Morning chat")
    expect(row).toBeInTheDocument()
    // Picking the row switches conversation → disconnects + loads messages.
    await user.click(row)
    await waitFor(() => expect(voice.disconnect).toHaveBeenCalledWith("conversation-switch"))
    await waitFor(() => expect(screen.getByText("loaded user line")).toBeInTheDocument())
  })

  it("shows the empty-state copy when there are no conversations", async () => {
    localStorage.setItem("sandy-show-history", "1")
    renderOverlay()
    expect(await screen.findByText(/No conversations yet/)).toBeInTheDocument()
  })

  it("shows an error message when the conversations fetch fails", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).includes("/v1/conversations")) {
        return { ok: false, status: 503, json: async () => ({}) }
      }
      return { ok: true, status: 200, json: async () => ({ providers: [] }) }
    })
    localStorage.setItem("sandy-show-history", "1")
    renderOverlay()
    expect(await screen.findByText(/load failed: HTTP 503/)).toBeInTheDocument()
  })

  it("New chat clears the active conversation id", async () => {
    const user = userEvent.setup()
    localStorage.setItem("sandy-show-history", "1")
    renderOverlay()
    await screen.findByText(/No conversations yet/)
    await user.click(screen.getByRole("button", { name: "Start a new conversation" }))
    await waitFor(() => expect(voice.disconnect).toHaveBeenCalledWith("conversation-switch"))
  })
})

// ── Mobile layout ────────────────────────────────────────────────────────────
describe("SandyOverlay - mobile layout", () => {
  it("renders single-column on mobile and stacks the debug rail below when debug is on", async () => {
    const user = userEvent.setup()
    isMobileValue = true
    renderOverlay()
    await user.click(screen.getByRole("button", { name: "Sandy menu" }))
    await user.click(screen.getByText("toggle-debug"))
    // On mobile, the debug rail is the compact stacked variant (still a region).
    expect(screen.getByRole("region", { name: "Sandy debug rail" })).toBeInTheDocument()
  })

  it("does not render the history rail on mobile even when history is enabled", () => {
    isMobileValue = true
    localStorage.setItem("sandy-show-history", "1")
    renderOverlay()
    expect(screen.queryByRole("region", { name: "Sandy chat history" })).not.toBeInTheDocument()
  })
})

// ── Jump-to-latest pill ──────────────────────────────────────────────────────
describe("SandyOverlay - jump-to-latest pill", () => {
  it("surfaces a jump pill after scrolling up and clears it on click", () => {
    voice = makeVoice({ state: "listening", userText: "line one" })
    const { rerender } = render(<SandyOverlay onClose={vi.fn()} />)
    const pane = screen.getByText("line one").closest("[aria-live='polite']") as HTMLElement
    expect(pane).toBeTruthy()

    // Simulate a tall, scrolled-up pane so onConvoScroll marks "not at bottom".
    Object.defineProperty(pane, "scrollHeight", { value: 1000, configurable: true })
    Object.defineProperty(pane, "clientHeight", { value: 200, configurable: true })
    Object.defineProperty(pane, "scrollTop", { value: 0, configurable: true, writable: true })
    fireEvent.scroll(pane)

    // New content arrives while scrolled up → pill should appear.
    voice.userText = "line one and more"
    rerender(<SandyOverlay onClose={vi.fn()} />)

    const pill = screen.getByRole("button", { name: "Jump to latest messages" })
    expect(pill).toBeInTheDocument()
    fireEvent.click(pill)
    expect(screen.queryByRole("button", { name: "Jump to latest messages" })).not.toBeInTheDocument()
  })
})

// ── DebugRail thinking panel ─────────────────────────────────────────────────
describe("SandyOverlay - DebugRail thinking panel", () => {
  it("renders the exposed thinking text when present", async () => {
    const user = userEvent.setup()
    voice = makeVoice({
      state: "thinking",
      thinking: { exposed: true, text: "chain of thought here", source: "model-x" },
    })
    renderOverlay()
    await user.click(screen.getByRole("button", { name: "Sandy menu" }))
    await user.click(screen.getByText("toggle-debug"))
    expect(screen.getByText("chain of thought here")).toBeInTheDocument()
    expect(screen.getByText(/source: model-x/)).toBeInTheDocument()
    expect(screen.getByText("exposed")).toBeInTheDocument()
  })

  it("renders the no-thinking placeholder when thinking is null", async () => {
    const user = userEvent.setup()
    renderOverlay()
    await user.click(screen.getByRole("button", { name: "Sandy menu" }))
    await user.click(screen.getByText("toggle-debug"))
    expect(screen.getByText(/no thinking received yet/)).toBeInTheDocument()
  })
})
