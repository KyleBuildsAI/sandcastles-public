/**
 * Coverage for SpeakerButton - the per-message read-aloud affordance.
 *
 * SpeakerButton is a thin presentational COMPONENT. It reads { supported,
 * status, speak, pause, resume, stop } from the useSpeechSynthesis hook and
 * renders a primary button that cycles play → pause → resume plus a separate
 * stop button (and an error glyph) while "this" speaker owns the synth.
 *
 * The component has no react-router / react-query / fetch surface and never
 * touches a browser API directly - every external is the useSpeechSynthesis
 * hook. So instead of stubbing speechSynthesis we mock that sibling module
 * (../useSpeechSynthesis) and hand each test the exact { supported, status }
 * world plus spies for speak/pause/resume/stop. That drives every branch:
 *   - hidden        → renders null
 *   - !supported    → disabled VolumeOff button
 *   - idle (!mine)  → Volume2, primary click → speak(opts)
 *   - speaking      → Pause, primary click → pause()
 *   - paused        → Play, primary click → resume()
 *   - mine          → stop button present, click → stop()
 *   - status.error  → AlertCircle glyph (only while mine)
 *   - small variant → smaller icon size path
 *
 * The test lives in src/chat/voice/__tests__/, so the component is
 * "../SpeakerButton" and the mocked hook is "../useSpeechSynthesis".
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { SpeakerButton, type SpeakerButtonProps } from "../SpeakerButton"
import type { VoiceSettings } from "../useVoiceSettings"
import type { SynthStatus } from "../speechSynthesis"

// ── Mock the speech-synthesis hook ────────────────────────────────────────────
//
// useSpeechSynthesis is the component's only dependency. We replace it with a
// spy-backed implementation whose returned status/supported are swapped per
// test via setSynth(). The speak/pause/resume/stop spies let each test assert
// the right manager call fired with the right payload.

const speakSpy = vi.fn()
const pauseSpy = vi.fn()
const resumeSpy = vi.fn()
const stopSpy = vi.fn()

interface SynthWorld {
  supported: boolean
  status: SynthStatus
}

const IDLE_STATUS: SynthStatus = { speakerId: null, state: "idle", error: null }

let world: SynthWorld = { supported: true, status: IDLE_STATUS }

function setSynth(over: Partial<SynthWorld> = {}) {
  world = {
    supported: over.supported ?? true,
    status: over.status ?? IDLE_STATUS,
  }
}

vi.mock("../useSpeechSynthesis", () => ({
  useSpeechSynthesis: () => ({
    supported: world.supported,
    status: world.status,
    voices: [],
    speak: speakSpy,
    pause: pauseSpy,
    resume: resumeSpy,
    stop: stopSpy,
  }),
}))

// ── Props factory ─────────────────────────────────────────────────────────────

const SETTINGS: VoiceSettings = {
  enable_readback: true,
  auto_read_replies: false,
  auto_send_after_voice: false,
  voice_uri: "voice-xyz",
  rate: 1.25,
  pitch: 0.75,
  language: "en-GB",
}

function makeProps(over: Partial<SpeakerButtonProps> = {}): SpeakerButtonProps {
  return {
    speakerId: "msg-1",
    text: "Hello world",
    settings: SETTINGS,
    ...over,
  }
}

function renderButton(over: Partial<SpeakerButtonProps> = {}) {
  const props = makeProps(over)
  return { ...render(<SpeakerButton {...props} />), props }
}

beforeEach(() => {
  setSynth()
  speakSpy.mockReset()
  pauseSpy.mockReset()
  resumeSpy.mockReset()
  stopSpy.mockReset()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── hidden gate ────────────────────────────────────────────────────────────────

describe("SpeakerButton - hidden", () => {
  it("renders nothing when hidden", () => {
    const { container } = renderButton({ hidden: true })
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })
})

// ── unsupported gate ─────────────────────────────────────────────────────────

describe("SpeakerButton - unsupported", () => {
  it("renders a disabled button with the not-supported title", () => {
    setSynth({ supported: false })
    renderButton()
    const btn = screen.getByRole("button")
    expect(btn).toBeDisabled()
    expect(btn).toHaveAttribute("title", "Read-aloud is not supported in this browser.")
  })

  it("does not call speak when the disabled button is clicked", async () => {
    const user = userEvent.setup()
    setSynth({ supported: false })
    renderButton()
    await user.click(screen.getByRole("button"))
    expect(speakSpy).not.toHaveBeenCalled()
  })

  it("uses the small icon size on the unsupported button when small", () => {
    setSynth({ supported: false })
    const { container } = renderButton({ small: true })
    const svg = container.querySelector("svg")
    expect(svg).toHaveAttribute("width", "12")
  })

  it("uses the default icon size on the unsupported button when not small", () => {
    setSynth({ supported: false })
    const { container } = renderButton()
    const svg = container.querySelector("svg")
    expect(svg).toHaveAttribute("width", "14")
  })
})

// ── idle (not mine) - play ──────────────────────────────────────────────────

describe("SpeakerButton - idle", () => {
  it("renders the Read-aloud primary button with no stop affordance", () => {
    renderButton()
    const primary = screen.getByRole("button", { name: "Read message aloud" })
    expect(primary).toHaveAttribute("title", "Read aloud")
    expect(screen.queryByRole("button", { name: "Stop read-aloud" })).not.toBeInTheDocument()
  })

  it("is idle even when another speaker owns the synth", () => {
    setSynth({ status: { speakerId: "other-msg", state: "speaking", error: null } })
    renderButton({ speakerId: "msg-1" })
    // Our button shows Read-aloud (idle), and no stop button (not mine).
    expect(screen.getByRole("button", { name: "Read message aloud" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Stop read-aloud" })).not.toBeInTheDocument()
  })

  it("calls speak() with the message + settings on primary click", async () => {
    const user = userEvent.setup()
    renderButton({ speakerId: "msg-1", text: "Hello world" })
    await user.click(screen.getByRole("button", { name: "Read message aloud" }))
    expect(speakSpy).toHaveBeenCalledTimes(1)
    expect(speakSpy).toHaveBeenCalledWith({
      speakerId: "msg-1",
      text: "Hello world",
      voiceURI: SETTINGS.voice_uri,
      rate: SETTINGS.rate,
      pitch: SETTINGS.pitch,
      language: SETTINGS.language,
    })
    expect(pauseSpy).not.toHaveBeenCalled()
    expect(resumeSpy).not.toHaveBeenCalled()
  })

  it("renders the small-variant primary icon at size 12", () => {
    const { container } = renderButton({ small: true })
    const svg = container.querySelector("svg")
    expect(svg).toHaveAttribute("width", "12")
  })
})

// ── speaking (mine) - pause ──────────────────────────────────────────────────

describe("SpeakerButton - speaking", () => {
  beforeEach(() => {
    setSynth({ status: { speakerId: "msg-1", state: "speaking", error: null } })
  })

  it("renders Pause affordance and a stop button while speaking", () => {
    renderButton({ speakerId: "msg-1" })
    const primary = screen.getByRole("button", { name: "Pause read-aloud" })
    expect(primary).toHaveAttribute("title", "Pause")
    expect(screen.getByRole("button", { name: "Stop read-aloud" })).toBeInTheDocument()
  })

  it("calls pause() on primary click while speaking", async () => {
    const user = userEvent.setup()
    renderButton({ speakerId: "msg-1" })
    await user.click(screen.getByRole("button", { name: "Pause read-aloud" }))
    expect(pauseSpy).toHaveBeenCalledTimes(1)
    expect(speakSpy).not.toHaveBeenCalled()
    expect(resumeSpy).not.toHaveBeenCalled()
  })

  it("calls stop() when the stop button is clicked", async () => {
    const user = userEvent.setup()
    renderButton({ speakerId: "msg-1" })
    await user.click(screen.getByRole("button", { name: "Stop read-aloud" }))
    expect(stopSpy).toHaveBeenCalledTimes(1)
  })
})

// ── paused (mine) - resume ───────────────────────────────────────────────────

describe("SpeakerButton - paused", () => {
  beforeEach(() => {
    setSynth({ status: { speakerId: "msg-1", state: "paused", error: null } })
  })

  it("renders the Resume affordance and a stop button while paused", () => {
    renderButton({ speakerId: "msg-1" })
    const primary = screen.getByRole("button", { name: "Resume read-aloud" })
    expect(primary).toHaveAttribute("title", "Resume")
    expect(screen.getByRole("button", { name: "Stop read-aloud" })).toBeInTheDocument()
  })

  it("calls resume() on primary click while paused", async () => {
    const user = userEvent.setup()
    renderButton({ speakerId: "msg-1" })
    await user.click(screen.getByRole("button", { name: "Resume read-aloud" }))
    expect(resumeSpy).toHaveBeenCalledTimes(1)
    expect(speakSpy).not.toHaveBeenCalled()
    expect(pauseSpy).not.toHaveBeenCalled()
  })
})

// ── error glyph ───────────────────────────────────────────────────────────────

describe("SpeakerButton - error glyph", () => {
  it("shows the AlertCircle error glyph when this speaker owns the synth and errored", () => {
    setSynth({ status: { speakerId: "msg-1", state: "idle", error: "Synthesis error: boom" } })
    const { container } = renderButton({ speakerId: "msg-1" })
    // The error span carries the message as a title.
    const errSpan = container.querySelector('span[title="Synthesis error: boom"]')
    expect(errSpan).not.toBeNull()
    // An svg (AlertCircle) renders inside the error span.
    expect((errSpan as HTMLElement).querySelector("svg")).not.toBeNull()
  })

  it("does not show the error glyph when the error belongs to a different speaker", () => {
    // status.error is set, but speakerId points elsewhere → not mine → no glyph.
    setSynth({ status: { speakerId: "other", state: "speaking", error: "Synthesis error: boom" } })
    const { container } = renderButton({ speakerId: "msg-1" })
    expect(container.querySelector('span[title="Synthesis error: boom"]')).toBeNull()
  })

  it("does not show the error glyph when mine but there is no error", () => {
    setSynth({ status: { speakerId: "msg-1", state: "speaking", error: null } })
    const { container } = renderButton({ speakerId: "msg-1" })
    // Only the primary + stop buttons; no error-title span.
    expect(container.querySelector('span[title^="Synthesis error"]')).toBeNull()
  })
})
