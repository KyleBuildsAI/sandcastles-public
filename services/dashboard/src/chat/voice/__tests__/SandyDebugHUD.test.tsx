/**
 * SandyDebugHUD - sticky voice-telemetry HUD coverage.
 *
 * SandyDebugHUD is a pure presentational React component driven by three
 * mutable refs (levels / telemetry / events) plus two optional prop objects
 * (visualLayerStatus, visualMeta). It does NOT touch the network, react-router,
 * or react-query, so there is no api/fetch seam to mock. The two browser seams
 * it DOES touch are:
 *   - setInterval (POLL_MS = 250): snapshots telemetryRef + eventsRef into
 *     React state. We drive this with vi fake timers + advanceTimersByTime.
 *   - requestAnimationFrame: a self-rescheduling tick that imperatively writes
 *     the RMS bar width, the RMS text, and the "session since ready" counter
 *     into refs (no React render). We capture the rAF callback and invoke it
 *     by hand inside act() so we control exactly how many frames run (the real
 *     self-reschedule would loop forever under fake timers).
 *   - navigator.clipboard.writeText / document.execCommand for "Copy debug
 *     log": both the happy clipboard path and the textarea+execCommand fallback
 *     (when clipboard rejects) are exercised.
 *
 * The test lives in src/chat/voice/__tests__/, so the component is "../SandyDebugHUD"
 * and its sibling type module is "../useSandyVoice" (one extra "../" vs. the
 * component's own "./useSandyVoice"). Extensionless imports match project style.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import SandyDebugHUD from "../SandyDebugHUD"
import type { SandyVoiceState, SandyLevels, SandyTelemetry, SandyEvent } from "../useSandyVoice"

// ── Telemetry / levels / events fixtures ─────────────────────────────────────

function telemetry(over: Partial<SandyTelemetry> = {}): SandyTelemetry {
  return {
    wsState: "idle",
    lastCloseCode: null,
    lastCloseReason: "",
    framesSentToServer: 0,
    framesReceivedFromServer: 0,
    totalAudioBytesReceived: 0,
    totalAudioBytesSent: 0,
    voiceModel: null,
    lastError: null,
    micCapturing: false,
    micSampleRate: null,
    micChannelCount: null,
    audioContextSampleRate: null,
    outgoingEncoding: null,
    outgoingSampleRate: null,
    sessionStartedAtMs: null,
    readyAtMs: null,
    firstOutFrameAtMs: null,
    firstInFrameAtMs: null,
    ...over,
  }
}

function levels(over: Partial<SandyLevels> = {}): SandyLevels {
  return { micRms: 0, playbackLevel: 0, ...over }
}

interface Refs {
  levelsRef: { current: { levels: SandyLevels } }
  telemetryRef: { current: { telemetry: SandyTelemetry } }
  eventsRef: { current: SandyEvent[] }
}

function makeRefs(opts: {
  levels?: SandyLevels
  telemetry?: SandyTelemetry
  events?: SandyEvent[]
} = {}): Refs {
  return {
    levelsRef: { current: { levels: opts.levels ?? levels() } },
    telemetryRef: { current: { telemetry: opts.telemetry ?? telemetry() } },
    eventsRef: { current: opts.events ?? [] },
  }
}

interface RenderOpts {
  state?: SandyVoiceState
  refs?: Refs
  visualLayerStatus?: React.ComponentProps<typeof SandyDebugHUD>["visualLayerStatus"]
  visualMeta?: React.ComponentProps<typeof SandyDebugHUD>["visualMeta"]
}

function renderHud(opts: RenderOpts = {}) {
  const refs = opts.refs ?? makeRefs()
  const utils = render(
    <SandyDebugHUD
      state={opts.state ?? "idle"}
      levelsRef={refs.levelsRef}
      telemetryRef={refs.telemetryRef}
      eventsRef={refs.eventsRef}
      visualLayerStatus={opts.visualLayerStatus}
      visualMeta={opts.visualMeta}
    />,
  )
  return { ...utils, refs }
}

/** A HudRow renders <span>{label}</span><span>{value}</span>. Find the value
 *  span paired with a given label, regardless of repeated text elsewhere. */
function rowValue(label: string): string {
  const labelEl = screen.getByText(label)
  const valueEl = labelEl.nextElementSibling
  if (!valueEl) throw new Error(`no value sibling for row "${label}"`)
  return valueEl.textContent ?? ""
}

// ── requestAnimationFrame capture ────────────────────────────────────────────
//
// The component's rAF tick reschedules itself; under fake timers a real loop
// would spin forever. So we install a manual rAF that records the latest
// callback and never auto-runs it - tests pull frames explicitly.

let rafCallbacks: FrameRequestCallback[] = []
let rafId = 0

function installManualRaf(): void {
  rafCallbacks = []
  rafId = 0
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    rafCallbacks.push(cb)
    return ++rafId
  })
  vi.stubGlobal("cancelAnimationFrame", (_id: number) => {})
}

/** Run the most-recently-scheduled rAF callback once (it will reschedule). */
function pumpRaf(time = 0): void {
  const cb = rafCallbacks[rafCallbacks.length - 1]
  if (cb) {
    act(() => {
      cb(time)
    })
  }
}

beforeEach(() => {
  installManualRaf()
})

afterEach(() => {
  // Only drain/reset timers when a test actually faked them - calling
  // runOnlyPendingTimers under real timers throws and would abort cleanup.
  if (vi.isFakeTimers()) {
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
  }
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// ── Static shell ─────────────────────────────────────────────────────────────

describe("SandyDebugHUD - shell", () => {
  it("renders the labelled region, the sticky title and the copy button", () => {
    renderHud()
    const region = screen.getByRole("region", { name: "Sandy debug HUD" })
    expect(region).toBeInTheDocument()
    expect(within(region).getByText("SANDY DEBUG (sticky - survives close)")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Copy debug log" })).toBeInTheDocument()
  })

  it("reflects the current voice state and ws state in their rows", () => {
    vi.useFakeTimers()
    renderHud({ state: "listening", refs: makeRefs({ telemetry: telemetry({ wsState: "open" }) }) })
    // `state` is a direct prop (live immediately); `ws state` comes from the
    // polled telemetry snapshot, so advance the interval to pull it in.
    expect(rowValue("state")).toBe("listening")
    act(() => {
      vi.advanceTimersByTime(250)
    })
    expect(rowValue("ws state")).toBe("open")
  })
})

// ── Initial empty render (all telemetry at INITIAL / dashes) ──────────────────

describe("SandyDebugHUD - empty / initial telemetry", () => {
  it("renders dashes and 'no' / zero placeholders before any poll snapshot", () => {
    renderHud()
    expect(rowValue("mic capturing")).toBe("no")
    expect(rowValue("time-to-ready")).toBe("-")
    expect(rowValue("session since ready")).toBe("-")
    expect(rowValue("1st out after ready")).toBe("-")
    expect(rowValue("1st in after ready")).toBe("-")
    expect(rowValue("mic format")).toBe("-")
    expect(rowValue("audioCtx SR")).toBe("-")
    expect(rowValue("outgoing audio")).toBe("-")
    expect(rowValue("frames sent")).toBe("0  (0B)")
    expect(rowValue("frames received")).toBe("0  (0B)")
    expect(rowValue("voice model")).toBe("-")
    expect(rowValue("visual_layer")).toBe("-")
    expect(rowValue("visual model")).toBe("-")
    expect(rowValue("last close")).toBe("-")
    expect(rowValue("last error")).toBe("-")
  })

  it("shows the empty event-log hint and a zero event count", () => {
    renderHud()
    expect(screen.getByText("no events yet - tap the circle")).toBeInTheDocument()
    expect(screen.getByText("event log (0)")).toBeInTheDocument()
    expect(screen.getByText("retained after close")).toBeInTheDocument()
  })
})

// ── Interval poll snapshots telemetry + events into state ─────────────────────

describe("SandyDebugHUD - poll snapshot", () => {
  it("copies the live telemetry ref into state after one poll tick, formatting every field", () => {
    vi.useFakeTimers()
    const refs = makeRefs({
      telemetry: telemetry({
        wsState: "open",
        micCapturing: true,
        micSampleRate: 16000,
        micChannelCount: 1,
        audioContextSampleRate: 48000,
        outgoingEncoding: "pcm16",
        outgoingSampleRate: 16000,
        framesSentToServer: 12,
        totalAudioBytesSent: 2048,
        framesReceivedFromServer: 7,
        totalAudioBytesReceived: 5 * 1048576,
        voiceModel: "gemini-live-2.5",
        sessionStartedAtMs: 1000,
        readyAtMs: 1500,
        firstOutFrameAtMs: 1700,
        firstInFrameAtMs: 2300,
        lastCloseCode: 1006,
        lastCloseReason: "abnormal",
        lastError: "boom",
      }),
    })
    renderHud({ state: "speaking", refs })

    // Before the first interval, state is still INITIAL → "no".
    expect(rowValue("mic capturing")).toBe("no")

    act(() => {
      vi.advanceTimersByTime(250)
    })

    expect(rowValue("mic capturing")).toBe("yes")
    // mic format: "16000Hz / 1ch"
    expect(rowValue("mic format")).toBe("16000Hz / 1ch")
    expect(rowValue("audioCtx SR")).toBe("48000Hz")
    expect(rowValue("outgoing audio")).toBe("pcm16 @ 16000Hz")
    // bytes: 2048 → "2.0KB"; 5 MiB → "5.00MB"
    expect(rowValue("frames sent")).toBe("12  (2.0KB)")
    expect(rowValue("frames received")).toBe("7  (5.00MB)")
    expect(rowValue("voice model")).toBe("gemini-live-2.5")
    // time-to-ready = 1500 - 1000 = 500 → "500ms"
    expect(rowValue("time-to-ready")).toBe("500ms")
    // 1st out after ready = 1700 - 1500 = 200 → "200ms"
    expect(rowValue("1st out after ready")).toBe("200ms")
    // 1st in after ready = 2300 - 1500 = 800 → "800ms"
    expect(rowValue("1st in after ready")).toBe("800ms")
    // last close = "1006 abnormal"
    expect(rowValue("last close")).toBe("1006 abnormal")
    expect(rowValue("last error")).toBe("boom")
  })

  it("formats a >=1s time-to-ready as seconds and a missing channel count as '?'", () => {
    vi.useFakeTimers()
    const refs = makeRefs({
      telemetry: telemetry({
        micSampleRate: 44100,
        micChannelCount: null,
        sessionStartedAtMs: 1000,
        readyAtMs: 3500, // 2500ms → "2.50s"
      }),
    })
    renderHud({ refs })
    act(() => {
      vi.advanceTimersByTime(250)
    })
    expect(rowValue("mic format")).toBe("44100Hz / ?ch")
    expect(rowValue("time-to-ready")).toBe("2.50s")
  })

  it("renders a close code of 0 with no reason as just the trimmed code", () => {
    vi.useFakeTimers()
    const refs = makeRefs({
      telemetry: telemetry({ lastCloseCode: 1000, lastCloseReason: "" }),
    })
    renderHud({ refs })
    act(() => {
      vi.advanceTimersByTime(250)
    })
    // `${code} ${reason}`.trim() with empty reason → "1000"
    expect(rowValue("last close")).toBe("1000")
  })

  it("renders newly-appended events as timestamped rows after a poll", () => {
    vi.useFakeTimers()
    const refs = makeRefs()
    renderHud({ refs })

    // Mutate the live events ref, then let the poll snapshot it.
    refs.eventsRef.current = [
      { t: 0, ts: "2026-05-29T00:00:00.000Z", tag: "CONNECT", detail: "ws open" },
      { t: 512, ts: "2026-05-29T00:00:00.512Z", tag: "READY" }, // no detail branch
    ]
    act(() => {
      vi.advanceTimersByTime(250)
    })

    expect(screen.getByText("event log (2)")).toBeInTheDocument()
    expect(screen.getByText("CONNECT")).toBeInTheDocument()
    expect(screen.getByText("ws open")).toBeInTheDocument()
    expect(screen.getByText("READY")).toBeInTheDocument()
    // Timestamp columns "0ms" and "512ms".
    expect(screen.getByText("0ms")).toBeInTheDocument()
    expect(screen.getByText("512ms")).toBeInTheDocument()
    // Empty-state hint is gone now that there are events.
    expect(screen.queryByText("no events yet - tap the circle")).not.toBeInTheDocument()
  })

  it("clears the interval on unmount so no further snapshots run", () => {
    vi.useFakeTimers()
    const clearSpy = vi.spyOn(globalThis, "clearInterval")
    const { unmount } = renderHud()
    unmount()
    expect(clearSpy).toHaveBeenCalled()
  })
})

// ── requestAnimationFrame-driven RMS bar + duration counter ──────────────────

describe("SandyDebugHUD - rAF RMS bar + session counter", () => {
  it("schedules a rAF on mount and writes the clamped RMS into the bar + text", () => {
    const refs = makeRefs({ levels: levels({ micRms: 0.42 }) })
    renderHud({ refs })

    // The mount effect scheduled exactly one frame.
    expect(rafCallbacks.length).toBe(1)

    pumpRaf()

    // Component writes "42.0%"; jsdom's CSSOM normalises a trailing ".0" away,
    // so style.width reads back as "42%". The rms text is unaffected.
    const bar = document.querySelector('div.bg-\\[\\#fde68a\\]') as HTMLElement
    expect(bar.style.width).toBe("42%")
    expect(screen.getByText("0.420")).toBeInTheDocument()
  })

  it("clamps an over-range RMS to 1 (100% bar, '1.000' text)", () => {
    const refs = makeRefs({ levels: levels({ micRms: 5 }) })
    renderHud({ refs })
    pumpRaf()
    const bar = document.querySelector('div.bg-\\[\\#fde68a\\]') as HTMLElement
    // "100.0%" → jsdom normalises to "100%".
    expect(bar.style.width).toBe("100%")
    expect(screen.getByText("1.000")).toBeInTheDocument()
  })

  it("clamps a negative RMS to 0 (0% bar, '0.000' text)", () => {
    const refs = makeRefs({ levels: levels({ micRms: -3 }) })
    renderHud({ refs })
    pumpRaf()
    const bar = document.querySelector('div.bg-\\[\\#fde68a\\]') as HTMLElement
    // "0.0%" → jsdom normalises to "0%".
    expect(bar.style.width).toBe("0%")
    expect(screen.getByText("0.000")).toBeInTheDocument()
  })

  it("shows a live 'session since ready' counter when readyAtMs is set", () => {
    const now = 1_000_000
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now)
    const refs = makeRefs({
      telemetry: telemetry({ readyAtMs: now - 3400 }), // 3.4s ago
    })
    renderHud({ refs })
    pumpRaf()
    // (3400 / 1000).toFixed(1) → "3.4s"
    expect(screen.getByText("3.4s")).toBeInTheDocument()
    nowSpy.mockRestore()
  })

  it("leaves the session counter as a dash while readyAtMs is null", () => {
    const refs = makeRefs({ telemetry: telemetry({ readyAtMs: null }) })
    renderHud({ refs })
    pumpRaf()
    // durText reflects the not-ready branch → "-"
    const labelEl = screen.getByText("session since ready")
    expect(labelEl.nextElementSibling?.textContent).toBe("-")
  })

  it("reschedules itself: each pumped frame queues the next one", () => {
    const refs = makeRefs({ levels: levels({ micRms: 0.1 }) })
    renderHud({ refs })
    const before = rafCallbacks.length
    pumpRaf()
    expect(rafCallbacks.length).toBe(before + 1)
  })

  it("cancels the animation frame on unmount", () => {
    const cancelSpy = vi.fn()
    vi.stubGlobal("cancelAnimationFrame", cancelSpy)
    const { unmount } = renderHud()
    unmount()
    expect(cancelSpy).toHaveBeenCalled()
  })
})

// ── Copy debug log ───────────────────────────────────────────────────────────

describe("SandyDebugHUD - copy debug log", () => {
  it("writes a full debug report to the clipboard and flashes 'Copied!'", async () => {
    vi.useFakeTimers()
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { clipboard: { writeText } } as unknown as Navigator)

    const refs = makeRefs({
      telemetry: telemetry({
        voiceModel: "gemini-live-2.5",
        micSampleRate: 16000,
        micChannelCount: 1,
        audioContextSampleRate: 48000,
        outgoingEncoding: "pcm16",
        outgoingSampleRate: 16000,
        framesSentToServer: 3,
        totalAudioBytesSent: 96,
        framesReceivedFromServer: 4,
        totalAudioBytesReceived: 128,
        sessionStartedAtMs: 1000,
        readyAtMs: 1400,
        firstOutFrameAtMs: 1600,
        firstInFrameAtMs: 1900,
        lastCloseCode: 1000,
        lastCloseReason: "normal",
        lastError: null,
      }),
      events: [{ t: 5, ts: "2026-05-29T00:00:00.005Z", tag: "FRAME", detail: "out" }],
    })
    renderHud({ state: "speaking", refs })

    const button = screen.getByRole("button", { name: "Copy debug log" })
    await act(async () => {
      button.click()
      await Promise.resolve()
    })

    expect(writeText).toHaveBeenCalledTimes(1)
    const payload = writeText.mock.calls[0][0] as string
    expect(payload).toContain("# Sandy debug log")
    expect(payload).toContain("state=speaking")
    expect(payload).toContain("voiceModel=gemini-live-2.5")
    expect(payload).toContain("mic=16000Hz/1ch  audioCtx=48000Hz")
    expect(payload).toContain("outgoing=pcm16@16000Hz")
    expect(payload).toContain("framesSent=3 bytesOut=96")
    expect(payload).toContain("framesRecv=4 bytesIn=128")
    expect(payload).toContain("timeToReady=400ms")
    expect(payload).toContain("firstOutFrameAfterReady=200ms")
    expect(payload).toContain("firstInFrameAfterReady=500ms")
    expect(payload).toContain("lastClose=1000 normal")
    expect(payload).toContain("lastError=-")
    // Event body line with padded timestamp + tag + detail.
    expect(payload).toContain("FRAME  out")

    // Button flips to the "Copied!" state.
    expect(screen.getByRole("button", { name: "Copied!" })).toBeInTheDocument()

    // After 1500ms the flash resets.
    act(() => {
      vi.advanceTimersByTime(1500)
    })
    expect(screen.getByRole("button", { name: "Copy debug log" })).toBeInTheDocument()
  })

  it("renders the em-dash fallbacks in the report when telemetry is empty", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { clipboard: { writeText } } as unknown as Navigator)

    renderHud({ state: "idle" })

    const button = screen.getByRole("button", { name: "Copy debug log" })
    await act(async () => {
      button.click()
      await Promise.resolve()
    })

    const payload = writeText.mock.calls[0][0] as string
    expect(payload).toContain("voiceModel=-")
    expect(payload).toContain("mic=?Hz/?ch  audioCtx=?Hz")
    expect(payload).toContain("outgoing=?@?Hz")
    // No sessionStarted/ready → "-" for the timing rows.
    expect(payload).toContain("timeToReady=-")
    expect(payload).toContain("firstOutFrameAfterReady=-")
    expect(payload).toContain("firstInFrameAfterReady=-")
    expect(payload).toContain("lastClose=-")
    expect(payload).toContain("lastError=-")
  })

  it("falls back to a textarea + execCommand when clipboard.writeText rejects", async () => {
    vi.useFakeTimers()
    const writeText = vi.fn().mockRejectedValue(new Error("denied"))
    vi.stubGlobal("navigator", { clipboard: { writeText } } as unknown as Navigator)
    const execCommand = vi.fn().mockReturnValue(true)
    // jsdom does not implement execCommand; define it.
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: execCommand,
    })
    const appendSpy = vi.spyOn(document.body, "appendChild")
    const removeSpy = vi.spyOn(document.body, "removeChild")

    renderHud({ state: "error" })

    const button = screen.getByRole("button", { name: "Copy debug log" })
    await act(async () => {
      button.click()
      // let the rejected promise settle and the catch run
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(writeText).toHaveBeenCalledTimes(1)
    expect(appendSpy).toHaveBeenCalled()
    expect(execCommand).toHaveBeenCalledWith("copy")
    expect(removeSpy).toHaveBeenCalled()
    // Fallback still flips the "Copied!" flash.
    expect(screen.getByRole("button", { name: "Copied!" })).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(1500)
    })
    expect(screen.getByRole("button", { name: "Copy debug log" })).toBeInTheDocument()
  })

  it("swallows a failing execCommand in the fallback without throwing", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"))
    vi.stubGlobal("navigator", { clipboard: { writeText } } as unknown as Navigator)
    const execCommand = vi.fn(() => {
      throw new Error("execCommand unavailable")
    })
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: execCommand,
    })

    renderHud({ state: "error" })
    const button = screen.getByRole("button", { name: "Copy debug log" })

    await act(async () => {
      button.click()
      await Promise.resolve()
      await Promise.resolve()
    })

    // The inner try/catch swallows execCommand throwing → button stays default,
    // and crucially nothing propagated.
    expect(execCommand).toHaveBeenCalled()
    expect(screen.getByRole("button", { name: "Copy debug log" })).toBeInTheDocument()
  })

  it("copies via the real userEvent click path too (clipboard happy path)", async () => {
    const user = userEvent.setup()
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal("navigator", { clipboard: { writeText } } as unknown as Navigator)

    renderHud({ state: "listening" })
    await user.click(screen.getByRole("button", { name: "Copy debug log" }))

    await waitFor(() => expect(writeText).toHaveBeenCalled())
    expect(screen.getByRole("button", { name: "Copied!" })).toBeInTheDocument()
  })
})

// ── visualLayerStatus prop branches ──────────────────────────────────────────

describe("SandyDebugHUD - visual layer status", () => {
  it("renders a dash when visualLayerStatus is null", () => {
    renderHud({ visualLayerStatus: null })
    expect(rowValue("visual_layer")).toBe("-")
  })

  it("renders just the status when only status is present", () => {
    renderHud({ visualLayerStatus: { status: "building" } })
    expect(rowValue("visual_layer")).toBe("building")
  })

  it("renders status + intent + latency for a fully-populated done status", () => {
    renderHud({
      visualLayerStatus: { status: "done", intent: "chart", latency_ms: 320 },
    })
    expect(rowValue("visual_layer")).toBe("done (chart) 320ms")
  })

  it("renders a truncated error suffix on a failed status", () => {
    const longErr = "x".repeat(60)
    renderHud({
      visualLayerStatus: { status: "failed", error: longErr },
    })
    // error sliced to 40 chars.
    expect(rowValue("visual_layer")).toBe("failed err=" + "x".repeat(40))
  })

  it("omits latency when latency_ms is zero (falsy) and intent when absent", () => {
    renderHud({
      visualLayerStatus: { status: "classifying", latency_ms: 0 },
    })
    expect(rowValue("visual_layer")).toBe("classifying")
  })
})

// ── visualMeta prop branches ─────────────────────────────────────────────────

describe("SandyDebugHUD - visual model meta", () => {
  it("renders a dash when visualMeta is null", () => {
    renderHud({ visualMeta: null })
    expect(rowValue("visual model")).toBe("-")
  })

  it("renders a dash when visualMeta has no model", () => {
    renderHud({ visualMeta: { latencyMs: 1500 } })
    expect(rowValue("visual model")).toBe("-")
  })

  it("renders just the model when no latency is given", () => {
    renderHud({ visualMeta: { model: "imagen-3" } })
    expect(rowValue("visual model")).toBe("imagen-3")
  })

  it("renders model + latency in seconds when latencyMs is a number", () => {
    renderHud({ visualMeta: { model: "imagen-3", latencyMs: 2400 } })
    // (2400 / 1000).toFixed(1) → "2.4s"
    expect(rowValue("visual model")).toBe("imagen-3  2.4s")
  })

  it("treats a zero latencyMs as a real number and renders 0.0s", () => {
    renderHud({ visualMeta: { model: "imagen-3", latencyMs: 0 } })
    expect(rowValue("visual model")).toBe("imagen-3  0.0s")
  })
})

// ── Auto-scroll effect ───────────────────────────────────────────────────────

describe("SandyDebugHUD - event-log auto-scroll", () => {
  it("scrolls the log container to the bottom when new events arrive", () => {
    vi.useFakeTimers()
    const refs = makeRefs()
    renderHud({ refs })

    // Give the scroll container a measurable scrollHeight via a getter, since
    // jsdom reports 0 for both scrollHeight and scrollTop.
    const container = document.querySelector(".overflow-y-auto") as HTMLElement
    Object.defineProperty(container, "scrollHeight", { configurable: true, value: 999 })
    let written = 0
    Object.defineProperty(container, "scrollTop", {
      configurable: true,
      get: () => written,
      set: (v: number) => { written = v },
    })

    refs.eventsRef.current = [{ t: 1, ts: "2026-05-29T00:00:00.001Z", tag: "E1" }]
    act(() => {
      vi.advanceTimersByTime(250)
    })

    // The events-changed effect set scrollTop = scrollHeight.
    expect(written).toBe(999)
  })
})
