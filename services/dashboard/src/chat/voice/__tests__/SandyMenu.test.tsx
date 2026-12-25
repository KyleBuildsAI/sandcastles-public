/**
 * Coverage for SandyMenu - the slide-in voice/settings panel.
 *
 * SandyMenu is a CONTROLLED presentational COMPONENT (default export). It takes
 * a large props bag of state + callbacks and renders:
 *   - a closed/open gate (returns null when `open` is false; an Escape-key
 *     listener that closes while open),
 *   - five toggle rows (Debug / Show Transcript / Ready chime / Chat history /
 *     Wave sound) rendered by the internal MenuToggleRow,
 *   - a radiogroup of voice-provider rows (green/red health dot, active border,
 *     reason title), selecting one fires onSetProvider,
 *   - an inline "needs an API key" hint shown ONLY when the *selected* provider's
 *     row is unhealthy and is not webspeech,
 *   - a Gemini-Live model-variant <select> shown ONLY when provider==="gemini-live",
 *   - a Visual-model <select> (always),
 *   - Test greeting button (closes + fires onTestGreeting) and the MicTestButton,
 *   - Visual-presentation + Voice-circle-style radiogroups (from the imported
 *     VISUAL_PRESENTATIONS / CIRCLE_STYLES tables),
 *   - the two Theme pills (ThemePill), and the Exit Sandy button (closes + onExit).
 *
 * MicTestButton is the only browser-API surface: it calls
 * navigator.mediaDevices.getUserMedia, builds an AudioContext + analyser, and
 * drives a requestAnimationFrame meter loop for ~5s. jsdom ships none of those,
 * so we stub getUserMedia / AudioContext / requestAnimationFrame /
 * cancelAnimationFrame / Date.now and capture the rAF callback to drive the loop
 * by hand inside act() (the capture-and-drive idiom from useWebSocket.test.ts).
 *
 * No react-router, react-query, or api/fetch here - every input is a prop, so no
 * providers and no module mocks are needed. The test lives in
 * src/chat/voice/__tests__/, so the component is "../SandyMenu".
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import SandyMenu, {
  SANDY_DEFAULT_MODELS,
  SANDY_VOICE_MODELS,
  SANDY_VISUAL_MODELS,
  type ProviderRow,
} from "../SandyMenu"
import { CIRCLE_STYLES } from "../SandyCircle"
import { VISUAL_PRESENTATIONS } from "../SandyArtifactStage"
import type { SandyProviderId } from "../useSandyProvider"
import type { SandyTheme } from "../useSandyTheme"

// ── Props factory ────────────────────────────────────────────────────────────
//
// Every callback is a spy so a test can both drive an interaction and assert the
// component called back. Overrides let each test pick provider / models / theme.

function makeProps(over: Partial<React.ComponentProps<typeof SandyMenu>> = {}) {
  const props = {
    open: true,
    onClose: vi.fn(),
    debugMode: false,
    onToggleDebugMode: vi.fn(),
    showTranscript: false,
    onToggleShowTranscript: vi.fn(),
    readyChime: true,
    onToggleReadyChime: vi.fn(),
    showHistory: false,
    onToggleShowHistory: vi.fn(),
    waveSound: true,
    onToggleWaveSound: vi.fn(),
    provider: "webspeech" as SandyProviderId,
    onSetProvider: vi.fn(),
    models: SANDY_DEFAULT_MODELS,
    voiceModel: SANDY_VOICE_MODELS[0],
    onSetVoiceModel: vi.fn(),
    visualModel: SANDY_VISUAL_MODELS[0].id,
    onSetVisualModel: vi.fn(),
    circleStyle: CIRCLE_STYLES[0].id,
    onSetCircleStyle: vi.fn(),
    visualStyle: VISUAL_PRESENTATIONS[0].id,
    onSetVisualStyle: vi.fn(),
    onTestGreeting: vi.fn(),
    theme: "gold" as SandyTheme,
    onSetTheme: vi.fn(),
    onExit: vi.fn(),
    ...over,
  }
  return props as React.ComponentProps<typeof SandyMenu>
}

function renderMenu(over: Partial<React.ComponentProps<typeof SandyMenu>> = {}) {
  const props = makeProps(over)
  const result = render(<SandyMenu {...props} />)
  return { ...result, props }
}

// ── Browser-audio stubs for MicTestButton ────────────────────────────────────
//
// getUserMedia resolves a fake MediaStream whose getTracks() returns one stop-
// able track. AudioContext exposes chainable createMediaStreamSource /
// createAnalyser stubs and a close() that resolves. requestAnimationFrame just
// records the callback so a test can invoke it synchronously inside act().

let rafCallbacks: FrameRequestCallback[] = []
let trackStop: ReturnType<typeof vi.fn>
let ctxClose: ReturnType<typeof vi.fn>
let analyserDisconnect: ReturnType<typeof vi.fn>
let getUserMedia: ReturnType<typeof vi.fn>

function fakeTrack() {
  trackStop = vi.fn()
  return { stop: trackStop }
}

function fakeStream() {
  const track = fakeTrack()
  return { getTracks: () => [track] } as unknown as MediaStream
}

function installAudioStubs(opts: { getUserMediaRejects?: Error; ctorThrows?: boolean } = {}) {
  rafCallbacks = []

  getUserMedia = opts.getUserMediaRejects
    ? vi.fn().mockRejectedValue(opts.getUserMediaRejects)
    : vi.fn().mockResolvedValue(fakeStream())

  vi.stubGlobal("navigator", {
    ...globalThis.navigator,
    mediaDevices: { getUserMedia },
  })

  analyserDisconnect = vi.fn()
  ctxClose = vi.fn().mockResolvedValue(undefined)

  const AudioContextStub = vi.fn(function (this: Record<string, unknown>) {
    if (opts.ctorThrows) throw new Error("AudioContext unsupported")
    this.createMediaStreamSource = vi.fn(() => ({ connect: vi.fn() }))
    this.createAnalyser = vi.fn(() => ({
      fftSize: 0,
      disconnect: analyserDisconnect,
      getByteTimeDomainData: (buf: Uint8Array) => {
        // Mid-rail-ish data so the RMS branch + width math both run.
        for (let i = 0; i < buf.length; i++) buf[i] = i % 2 === 0 ? 200 : 56
      },
    }))
    this.close = ctxClose
  })
  vi.stubGlobal("AudioContext", AudioContextStub)
  vi.stubGlobal("webkitAudioContext", AudioContextStub)

  vi.stubGlobal("requestAnimationFrame", vi.fn((cb: FrameRequestCallback) => {
    rafCallbacks.push(cb)
    return rafCallbacks.length // a non-zero handle
  }))
  vi.stubGlobal("cancelAnimationFrame", vi.fn())
}

/** Invoke the most-recently-scheduled rAF frame inside act(). */
function runFrame() {
  const cb = rafCallbacks[rafCallbacks.length - 1]
  if (!cb) throw new Error("no rAF frame was scheduled")
  act(() => { cb(performance.now()) })
}

beforeEach(() => {
  installAudioStubs()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// ── Open / closed gate + Escape key ──────────────────────────────────────────

describe("SandyMenu - open/closed gate", () => {
  it("renders nothing when closed", () => {
    const { container } = renderMenu({ open: false })
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByRole("menu", { name: "Sandy menu" })).not.toBeInTheDocument()
  })

  it("renders the panel shell when open", () => {
    renderMenu()
    expect(screen.getByRole("menu", { name: "Sandy menu" })).toBeInTheDocument()
    expect(screen.getByText("Sandy")).toBeInTheDocument()
  })

  it("closes on Escape while open", () => {
    const { props } = renderMenu()
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    })
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  it("ignores non-Escape keys", () => {
    const { props } = renderMenu()
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }))
    })
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it("removes the key listener after closing (no onClose when key fires post-close)", () => {
    const { rerender, props } = renderMenu()
    rerender(<SandyMenu {...makeProps({ ...props, open: false })} />)
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    })
    // Listener was torn down by the effect cleanup → onClose not called again.
    expect(props.onClose).not.toHaveBeenCalled()
  })
})

// ── Close buttons (backdrop + X) ──────────────────────────────────────────────

describe("SandyMenu - close affordances", () => {
  it("closes when the backdrop is clicked", async () => {
    const user = userEvent.setup()
    const { props } = renderMenu()
    // Two elements carry aria-label "Close menu": the backdrop and the X button.
    const [backdrop] = screen.getAllByRole("button", { name: "Close menu" })
    await user.click(backdrop)
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  it("closes when the X button is clicked", async () => {
    const user = userEvent.setup()
    const { props } = renderMenu()
    const closers = screen.getAllByRole("button", { name: "Close menu" })
    await user.click(closers[closers.length - 1])
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })
})

// ── Toggle rows ───────────────────────────────────────────────────────────────

describe("SandyMenu - toggle rows", () => {
  it("renders all five switches with their checked state reflected in aria-checked", () => {
    renderMenu({
      debugMode: true, showTranscript: false, readyChime: true, showHistory: false, waveSound: true,
    })
    expect(screen.getByRole("switch", { name: "Debug Mode" })).toBeChecked()
    expect(screen.getByRole("switch", { name: "Show Transcript" })).not.toBeChecked()
    expect(screen.getByRole("switch", { name: "Ready chime" })).toBeChecked()
    expect(screen.getByRole("switch", { name: "Chat history panel" })).not.toBeChecked()
    expect(screen.getByRole("switch", { name: "Wave sound" })).toBeChecked()
  })

  it("fires the matching callback for each toggle", async () => {
    const user = userEvent.setup()
    const { props } = renderMenu()
    await user.click(screen.getByRole("switch", { name: "Debug Mode" }))
    await user.click(screen.getByRole("switch", { name: "Show Transcript" }))
    await user.click(screen.getByRole("switch", { name: "Ready chime" }))
    await user.click(screen.getByRole("switch", { name: "Chat history panel" }))
    await user.click(screen.getByRole("switch", { name: "Wave sound" }))
    expect(props.onToggleDebugMode).toHaveBeenCalledTimes(1)
    expect(props.onToggleShowTranscript).toHaveBeenCalledTimes(1)
    expect(props.onToggleReadyChime).toHaveBeenCalledTimes(1)
    expect(props.onToggleShowHistory).toHaveBeenCalledTimes(1)
    expect(props.onToggleWaveSound).toHaveBeenCalledTimes(1)
  })
})

// ── Voice-provider radiogroup ─────────────────────────────────────────────────

describe("SandyMenu - voice model rows", () => {
  it("renders one radio per model with the active one checked and the rest unchecked", () => {
    renderMenu({ provider: "gemini-live" })
    const group = screen.getByRole("radiogroup", { name: "Voice model" })
    const radios = within(group).getAllByRole("radio")
    expect(radios).toHaveLength(SANDY_DEFAULT_MODELS.length)

    const active = within(group).getByRole("radio", { name: /Gemini Live/ })
    expect(active).toHaveAttribute("aria-checked", "true")
    const inactive = within(group).getByRole("radio", { name: /ElevenLabs/ })
    expect(inactive).toHaveAttribute("aria-checked", "false")
  })

  it("shows a green dot for healthy rows and a red dot for unhealthy ones", () => {
    renderMenu()
    // webspeech is the only healthy default row.
    expect(screen.getByLabelText("healthy")).toBeInTheDocument()
    const unhealthy = screen.getAllByLabelText("unhealthy")
    expect(unhealthy.length).toBe(SANDY_DEFAULT_MODELS.length - 1)
    expect(unhealthy[0].className).toContain("bg-rose-500")
  })

  it("calls onSetProvider with the clicked model id", async () => {
    const user = userEvent.setup()
    const { props } = renderMenu({ provider: "webspeech" })
    const group = screen.getByRole("radiogroup", { name: "Voice model" })
    await user.click(within(group).getByRole("radio", { name: /ElevenLabs/ }))
    expect(props.onSetProvider).toHaveBeenCalledWith("elevenlabs")
  })
})

// ── Unhealthy-row inline hint ─────────────────────────────────────────────────

describe("SandyMenu - unhealthy provider hint", () => {
  it("shows the 'needs an API key' hint when the selected provider's row is unhealthy", () => {
    // Default ElevenLabs row is unhealthy; selecting it surfaces the hint.
    renderMenu({ provider: "elevenlabs" })
    expect(screen.getByText("ElevenLabs needs an API key.")).toBeInTheDocument()
    expect(screen.getByText(/Set it in/)).toBeInTheDocument()
    expect(screen.getByText("/opt/sandcastles/.env")).toBeInTheDocument()
    expect(screen.getByText(/reason: loading…/)).toBeInTheDocument()
  })

  it("hides the hint when the selected provider is healthy", () => {
    renderMenu({ provider: "webspeech" })
    expect(screen.queryByText(/needs an API key/)).not.toBeInTheDocument()
  })

  it("hides the hint for webspeech even if that row were unhealthy", () => {
    const models: ProviderRow[] = SANDY_DEFAULT_MODELS.map((m) =>
      m.id === "webspeech" ? { ...m, healthy: false, reason: "forced" } : { ...m },
    )
    renderMenu({ provider: "webspeech", models })
    expect(screen.queryByText(/needs an API key/)).not.toBeInTheDocument()
  })

  it("hides the hint when the selected provider has no matching row", () => {
    // provider points at a row that isn't present → row is undefined → no hint.
    const models: ProviderRow[] = SANDY_DEFAULT_MODELS.filter((m) => m.id !== "elevenlabs")
    renderMenu({ provider: "elevenlabs", models })
    expect(screen.queryByText(/needs an API key/)).not.toBeInTheDocument()
  })
})

// ── Gemini-Live variant select (conditional) ──────────────────────────────────

describe("SandyMenu - gemini-live variant select", () => {
  it("renders the variant <select> only when the provider is gemini-live", () => {
    const { rerender } = renderMenu({ provider: "webspeech" })
    expect(screen.queryByText("Gemini Live model variant")).not.toBeInTheDocument()

    rerender(<SandyMenu {...makeProps({ provider: "gemini-live" })} />)
    expect(screen.getByText("Gemini Live model variant")).toBeInTheDocument()
    const select = screen.getByRole("combobox", { name: "Voice model" })
    expect(within(select).getAllByRole("option")).toHaveLength(SANDY_VOICE_MODELS.length)
  })

  it("reflects the current voiceModel and fires onSetVoiceModel on change", async () => {
    const user = userEvent.setup()
    const { props } = renderMenu({ provider: "gemini-live", voiceModel: SANDY_VOICE_MODELS[0] })
    const select = screen.getByRole("combobox", { name: "Voice model" }) as HTMLSelectElement
    expect(select.value).toBe(SANDY_VOICE_MODELS[0])
    await user.selectOptions(select, SANDY_VOICE_MODELS[1])
    expect(props.onSetVoiceModel).toHaveBeenCalledWith(SANDY_VOICE_MODELS[1])
  })
})

// ── Visual-model select (always present) ──────────────────────────────────────

describe("SandyMenu - visual model select", () => {
  it("renders all visual-model options and fires onSetVisualModel on change", async () => {
    const user = userEvent.setup()
    const { props } = renderMenu({ visualModel: SANDY_VISUAL_MODELS[0].id })
    const select = screen.getByRole("combobox", { name: "Visual model" }) as HTMLSelectElement
    expect(within(select).getAllByRole("option")).toHaveLength(SANDY_VISUAL_MODELS.length)
    expect(select.value).toBe(SANDY_VISUAL_MODELS[0].id)
    await user.selectOptions(select, SANDY_VISUAL_MODELS[2].id)
    expect(props.onSetVisualModel).toHaveBeenCalledWith(SANDY_VISUAL_MODELS[2].id)
  })
})

// ── Test greeting + Exit (both close first) ────────────────────────────────────

describe("SandyMenu - test greeting / exit", () => {
  it("closes then fires onTestGreeting", async () => {
    const user = userEvent.setup()
    const { props } = renderMenu()
    await user.click(screen.getByRole("button", { name: /Test greeting/ }))
    expect(props.onClose).toHaveBeenCalledTimes(1)
    expect(props.onTestGreeting).toHaveBeenCalledTimes(1)
  })

  it("closes then fires onExit", async () => {
    const user = userEvent.setup()
    const { props } = renderMenu()
    await user.click(screen.getByRole("button", { name: "Exit Sandy" }))
    expect(props.onClose).toHaveBeenCalledTimes(1)
    expect(props.onExit).toHaveBeenCalledTimes(1)
  })
})

// ── Visual-presentation + circle-style radiogroups ─────────────────────────────

describe("SandyMenu - presentation / circle style radiogroups", () => {
  it("marks the active visual presentation and calls onSetVisualStyle on pick", async () => {
    const user = userEvent.setup()
    const { props } = renderMenu({ visualStyle: VISUAL_PRESENTATIONS[0].id })
    const group = screen.getByRole("radiogroup", { name: "Visual presentation" })
    const radios = within(group).getAllByRole("radio")
    expect(radios).toHaveLength(VISUAL_PRESENTATIONS.length)
    expect(radios[0]).toHaveAttribute("aria-checked", "true")
    expect(radios[1]).toHaveAttribute("aria-checked", "false")

    await user.click(radios[1])
    expect(props.onSetVisualStyle).toHaveBeenCalledWith(VISUAL_PRESENTATIONS[1].id)
  })

  it("marks the active circle style and calls onSetCircleStyle on pick", async () => {
    const user = userEvent.setup()
    const { props } = renderMenu({ circleStyle: CIRCLE_STYLES[0].id })
    const group = screen.getByRole("radiogroup", { name: "Voice circle style" })
    const radios = within(group).getAllByRole("radio")
    expect(radios).toHaveLength(CIRCLE_STYLES.length)
    expect(radios[0]).toHaveAttribute("aria-checked", "true")

    await user.click(radios[2])
    expect(props.onSetCircleStyle).toHaveBeenCalledWith(CIRCLE_STYLES[2].id)
  })
})

// ── Theme pills ────────────────────────────────────────────────────────────────

describe("SandyMenu - theme pills", () => {
  it("marks the active theme pill (gold) and leaves blue inactive", () => {
    renderMenu({ theme: "gold" })
    const group = screen.getByRole("radiogroup", { name: "Theme" })
    expect(within(group).getByRole("radio", { name: "Gold" })).toHaveAttribute("aria-checked", "true")
    expect(within(group).getByRole("radio", { name: "Blue" })).toHaveAttribute("aria-checked", "false")
  })

  it("fires onSetTheme with the picked value", async () => {
    const user = userEvent.setup()
    const { props } = renderMenu({ theme: "gold" })
    const group = screen.getByRole("radiogroup", { name: "Theme" })
    await user.click(within(group).getByRole("radio", { name: "Blue" }))
    expect(props.onSetTheme).toHaveBeenCalledWith("blue")
  })
})

// ── MicTestButton - start / meter / auto-stop / manual-stop / errors ────────────

describe("SandyMenu - mic test (happy path)", () => {
  it("starts capture, drives the meter, and auto-stops after 5s, releasing resources", async () => {
    const user = userEvent.setup()
    // A controllable clock: start at 0 so t0 is captured as 0, then we bump it
    // explicitly between frames. (A mockReturnValueOnce chain is fragile here -
    // waitFor/userEvent polling may call Date.now() and eat the queued values.)
    let nowMs = 0
    vi.spyOn(Date, "now").mockImplementation(() => nowMs)

    renderMenu()
    const button = screen.getByRole("button", { name: /Test my mic/ })
    await user.click(button)

    // getUserMedia was requested and the AudioContext graph was built.
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(rafCallbacks.length).toBeGreaterThan(0))
    expect(screen.getByRole("button", { name: /Stop mic test/ })).toBeInTheDocument()

    // Frame 1: still under 5s → updates the meter width and schedules another frame.
    nowMs = 100
    runFrame()
    const bar = document.querySelector(".bg-\\[\\#fde68a\\]") as HTMLElement
    expect(bar.style.width).not.toBe("0%")

    // Frame 2: clock crosses 5s → stop() resets the bar, releases track + context.
    nowMs = 6000
    runFrame()
    await waitFor(() => expect(screen.getByRole("button", { name: /Test my mic/ })).toBeInTheDocument())
    expect(trackStop).toHaveBeenCalledTimes(1)
    expect(ctxClose).toHaveBeenCalledTimes(1)
    expect(analyserDisconnect).toHaveBeenCalledTimes(1)
    expect(bar.style.width).toBe("0%")
  })

  it("stops on a second click while active (manual stop)", async () => {
    const user = userEvent.setup()
    vi.spyOn(Date, "now").mockReturnValue(0) // never crosses 5s on its own
    renderMenu()

    await user.click(screen.getByRole("button", { name: /Test my mic/ }))
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1))
    runFrame() // a frame runs and schedules the next one (still under 5s)
    const stopBtn = await screen.findByRole("button", { name: /Stop mic test/ })

    await user.click(stopBtn)
    await waitFor(() => expect(screen.getByRole("button", { name: /Test my mic/ })).toBeInTheDocument())
    expect(trackStop).toHaveBeenCalledTimes(1)
    // getUserMedia is not called again by the stop path.
    expect(getUserMedia).toHaveBeenCalledTimes(1)
  })

  it("ignores a re-entrant start while already active", async () => {
    const user = userEvent.setup()
    vi.spyOn(Date, "now").mockReturnValue(0)
    renderMenu()

    const button = screen.getByRole("button", { name: /Test my mic/ })
    await user.click(button)
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(1))
    // The button text flips to "Stop mic test"; clicking again calls stop, not
    // a second start - so getUserMedia is never invoked twice.
    const stopBtn = await screen.findByRole("button", { name: /Stop mic test/ })
    await user.click(stopBtn)
    expect(getUserMedia).toHaveBeenCalledTimes(1)
  })
})

describe("SandyMenu - mic test (error paths)", () => {
  it("surfaces a permission-denied getUserMedia rejection as an error message", async () => {
    const user = userEvent.setup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    installAudioStubs({ getUserMediaRejects: new Error("Permission denied") })
    vi.spyOn(Date, "now").mockReturnValue(0)

    renderMenu()
    await user.click(screen.getByRole("button", { name: /Test my mic/ }))

    expect(await screen.findByText("Permission denied")).toBeInTheDocument()
    // Failed start releases back to the idle label.
    expect(screen.getByRole("button", { name: /Test my mic/ })).toBeInTheDocument()
    // No AudioContext graph was built (getTracks track never started).
    expect(ctxClose).not.toHaveBeenCalled()
  })

  it("stringifies a non-Error rejection from getUserMedia", async () => {
    const user = userEvent.setup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    installAudioStubs()
    getUserMedia.mockRejectedValue("boom-string")
    vi.spyOn(Date, "now").mockReturnValue(0)

    renderMenu()
    await user.click(screen.getByRole("button", { name: /Test my mic/ }))
    expect(await screen.findByText("boom-string")).toBeInTheDocument()
  })

  it("surfaces an AudioContext construction failure (post-getUserMedia) as an error", async () => {
    const user = userEvent.setup()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    installAudioStubs({ ctorThrows: true })
    vi.spyOn(Date, "now").mockReturnValue(0)

    renderMenu()
    await user.click(screen.getByRole("button", { name: /Test my mic/ }))

    // getUserMedia resolved, but `new AudioContext()` threw → caught → error shown,
    // resources released, and the button returns to idle.
    expect(await screen.findByText("AudioContext unsupported")).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole("button", { name: /Test my mic/ })).toBeInTheDocument())
    expect(trackStop).toHaveBeenCalledTimes(1)
  })
})
