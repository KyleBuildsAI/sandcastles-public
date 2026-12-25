/**
 * VoiceSettingsPopover - component coverage.
 *
 * VoiceSettingsPopover is the single voice-control surface in the composer
 * toolbar: a gear-on-mic button that toggles a popover of read-aloud toggles,
 * language + voice selectors, and rate/pitch sliders. It is a pure presentation
 * component driven by two props (`settings`, `onChange`) plus the shared
 * `useSpeechSynthesis` hook (supported flag, voice list, speak status, stop()).
 *
 * The only collaborator seam is `../useSpeechSynthesis`. We mock it with a
 * vi.fn() so each test controls `supported` / `voices` / `status` / `stop`
 * directly - that fully sidesteps the singleton synth manager and the Web
 * Speech browser APIs (none of which the component touches itself, since they
 * live behind the mocked hook). No react-router / react-query / api / fetch /
 * audio / canvas surfaces are reachable from this component.
 *
 * The component lives one level up at `../VoiceSettingsPopover`; the
 * VoiceSettings type comes from `../useVoiceSettings`.
 *
 * Branch surface exercised:
 *   - Button toggle open/close; gear (Settings2) vs ChevronUp icon swap.
 *   - Trigger styling: open (elevated), speaking (sand), idle (muted) branches.
 *   - Outside-click + Escape-key close handlers (and the inside-click no-close).
 *   - Stop-audio button visible only while speaking/paused → calls stop().
 *   - The three Toggles wired to onChange; auto_read_replies disabled when
 *     enable_readback is false.
 *   - Language <select> onChange.
 *   - Voice <select>: disabled + unsupported notice when !supported; onChange
 *     emitting a uri and emitting null for the empty "Browser default" option.
 *   - filteredVoices memo: empty list; Google filter; non-Google fallback;
 *     language narrowing; no-language-match → pool fallback; (network) label.
 *   - Purge effect: a persisted non-Google voice_uri clears to null; a Google
 *     one is kept; an unknown uri is a no-op.
 *   - Rate / Pitch sliders + their formatted labels.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { VoiceSettings } from "../useVoiceSettings"

// ── useSpeechSynthesis seam ──────────────────────────────────────────────────
vi.mock("../useSpeechSynthesis", () => ({
  useSpeechSynthesis: vi.fn(),
}))

import { useSpeechSynthesis } from "../useSpeechSynthesis"
import { VoiceSettingsPopover } from "../VoiceSettingsPopover"

const useSpeechSynthesisMock = useSpeechSynthesis as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

type SynthState = "idle" | "speaking" | "paused"

function settings(over: Partial<VoiceSettings> = {}): VoiceSettings {
  return {
    enable_readback: true,
    auto_read_replies: false,
    auto_send_after_voice: false,
    voice_uri: null,
    rate: 1.0,
    pitch: 1.0,
    language: "en-US",
    ...over,
  }
}

/** Minimal SpeechSynthesisVoice-shaped object for the dropdown. */
function voice(over: Partial<SpeechSynthesisVoice> = {}): SpeechSynthesisVoice {
  return {
    name: "Voice",
    voiceURI: "voice://default",
    lang: "en-US",
    localService: true,
    default: false,
    ...over,
  } as SpeechSynthesisVoice
}

interface HookOpts {
  supported?: boolean
  voices?: SpeechSynthesisVoice[]
  state?: SynthState
  stop?: Mock
}

function wireHook(opts: HookOpts = {}): { stop: Mock } {
  const stop = opts.stop ?? vi.fn()
  useSpeechSynthesisMock.mockReturnValue({
    supported: opts.supported ?? true,
    voices: opts.voices ?? [],
    status: { speakerId: null, state: opts.state ?? "idle", error: null },
    stop,
    // Unused by the component but part of the hook's surface.
    speak: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
  })
  return { stop }
}

/** Render the popover, returning the onChange spy + a user-event session. */
function renderPopover(over: Partial<VoiceSettings> = {}) {
  const onChange = vi.fn()
  const user = userEvent.setup()
  const utils = render(<VoiceSettingsPopover settings={settings(over)} onChange={onChange} />)
  return { onChange, user, ...utils }
}

/** Open the popover by clicking the trigger and waiting for the panel.
 *  "Voice" appears twice (header + the Voice <label>), so we anchor on the
 *  unique "Enable read-aloud" toggle label instead. */
async function open(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Voice settings" }))
  await screen.findByText("Enable read-aloud")
}

beforeEach(() => {
  wireHook()
})

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// ── Trigger button + open/close ──────────────────────────────────────────────

describe("VoiceSettingsPopover - trigger + open/close", () => {
  it("renders the gear trigger collapsed with the panel hidden", () => {
    renderPopover()
    expect(screen.getByRole("button", { name: "Voice settings" })).toBeInTheDocument()
    // Panel content (the "Voice" header) is absent until opened.
    expect(screen.queryByText("Voice")).not.toBeInTheDocument()
  })

  it("opens the panel on click, revealing controls and swapping the icon to ChevronUp", async () => {
    const { user } = renderPopover()
    const trigger = screen.getByRole("button", { name: "Voice settings" })

    // Collapsed → gear icon (lucide-settings-2).
    expect(trigger.querySelector("svg.lucide-settings-2")).toBeTruthy()

    await user.click(trigger)
    await screen.findByText("Enable read-aloud")

    // "Voice" appears twice once open (header + the voice <label>).
    expect(screen.getAllByText("Voice")).toHaveLength(2)
    expect(screen.getByText("Language")).toBeInTheDocument()
    // Open → chevron-up icon.
    expect(trigger.querySelector("svg.lucide-chevron-up")).toBeTruthy()
  })

  it("toggles closed again on a second trigger click", async () => {
    const { user } = renderPopover()
    const trigger = screen.getByRole("button", { name: "Voice settings" })

    await user.click(trigger)
    await screen.findByText("Enable read-aloud")

    await user.click(trigger)
    await waitFor(() => expect(screen.queryByText("Enable read-aloud")).not.toBeInTheDocument())
  })

  it("applies the muted (idle) trigger styling when nothing is speaking", () => {
    wireHook({ state: "idle" })
    renderPopover()
    const trigger = screen.getByRole("button", { name: "Voice settings" })
    expect(trigger.className).toContain("text-sc-muted")
    expect(trigger.className).not.toContain("text-sc-sand")
  })

  it("applies the sand (speaking) trigger styling while audio is playing", () => {
    wireHook({ state: "speaking" })
    renderPopover()
    const trigger = screen.getByRole("button", { name: "Voice settings" })
    expect(trigger.className).toContain("text-sc-sand")
  })

  it("applies the elevated trigger styling once open (open wins over speaking)", async () => {
    wireHook({ state: "speaking" })
    const { user } = renderPopover()
    const trigger = screen.getByRole("button", { name: "Voice settings" })

    await user.click(trigger)
    await screen.findByText("Enable read-aloud")
    expect(trigger.className).toContain("bg-sc-elevated")
    expect(trigger.className).toContain("text-sc-text")
  })
})

// ── Outside click / Escape close handlers ────────────────────────────────────

describe("VoiceSettingsPopover - dismiss handlers", () => {
  it("closes when a mousedown lands outside the popover root", async () => {
    const { user } = renderPopover()
    await open(user)

    act(() => {
      document.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
    })

    await waitFor(() => expect(screen.queryByText("Voice")).not.toBeInTheDocument())
  })

  it("stays open when the mousedown lands inside the popover root", async () => {
    const { user } = renderPopover()
    await open(user)

    const langLabel = screen.getByText("Language")
    act(() => {
      langLabel.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
    })

    // Still mounted - inside-click is ignored by the contains() guard.
    expect(screen.getByText("Enable read-aloud")).toBeInTheDocument()
  })

  it("closes when Escape is pressed", async () => {
    const { user } = renderPopover()
    await open(user)

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    })

    await waitFor(() => expect(screen.queryByText("Voice")).not.toBeInTheDocument())
  })

  it("ignores non-Escape keydowns", async () => {
    const { user } = renderPopover()
    await open(user)

    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }))
    })

    expect(screen.getByText("Enable read-aloud")).toBeInTheDocument()
  })
})

// ── Stop-audio button ────────────────────────────────────────────────────────

describe("VoiceSettingsPopover - stop audio", () => {
  it("hides the Stop audio button when idle", async () => {
    wireHook({ state: "idle" })
    const { user } = renderPopover()
    await open(user)
    expect(screen.queryByRole("button", { name: "Stop audio" })).not.toBeInTheDocument()
  })

  it("shows Stop audio while speaking and calls stop() on click", async () => {
    const { stop } = wireHook({ state: "speaking" })
    const { user } = renderPopover()
    await open(user)

    const stopBtn = screen.getByRole("button", { name: "Stop audio" })
    expect(stopBtn).toBeInTheDocument()
    await user.click(stopBtn)
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it("shows Stop audio while paused (paused counts as speaking)", async () => {
    wireHook({ state: "paused" })
    const { user } = renderPopover()
    await open(user)
    expect(screen.getByRole("button", { name: "Stop audio" })).toBeInTheDocument()
  })
})

// ── Toggles ──────────────────────────────────────────────────────────────────

describe("VoiceSettingsPopover - toggles", () => {
  it("reflects checked state and emits onChange for the enable_readback toggle", async () => {
    const { onChange, user } = renderPopover({ enable_readback: true })
    await open(user)

    const enable = screen.getByRole("checkbox", { name: /Enable read-aloud/ })
    expect(enable).toBeChecked()
    await user.click(enable)
    expect(onChange).toHaveBeenCalledWith("enable_readback", false)
  })

  it("emits onChange for auto-read when enable_readback is on", async () => {
    const { onChange, user } = renderPopover({ enable_readback: true, auto_read_replies: false })
    await open(user)

    const autoRead = screen.getByRole("checkbox", { name: /Auto-read AI replies/ })
    expect(autoRead).not.toBeChecked()
    expect(autoRead).not.toBeDisabled()
    await user.click(autoRead)
    expect(onChange).toHaveBeenCalledWith("auto_read_replies", true)
  })

  it("disables the auto-read toggle when readback is off and blocks its onChange", async () => {
    const { onChange, user } = renderPopover({ enable_readback: false })
    await open(user)

    const autoRead = screen.getByRole("checkbox", { name: /Auto-read AI replies/ })
    expect(autoRead).toBeDisabled()
    // The disabled label carries the opacity / not-allowed branch.
    const label = autoRead.closest("label") as HTMLElement
    expect(label.className).toContain("opacity-50")
    expect(label.className).toContain("cursor-not-allowed")

    await user.click(autoRead)
    expect(onChange).not.toHaveBeenCalledWith("auto_read_replies", expect.anything())
  })

  it("emits onChange for the auto-send-after-voice toggle", async () => {
    const { onChange, user } = renderPopover({ auto_send_after_voice: false })
    await open(user)

    const autoSend = screen.getByRole("checkbox", { name: /Auto-send after voice input/ })
    await user.click(autoSend)
    expect(onChange).toHaveBeenCalledWith("auto_send_after_voice", true)
  })

  it("reflects an already-checked auto-send toggle and flips it off", async () => {
    const { onChange, user } = renderPopover({ auto_send_after_voice: true })
    await open(user)

    const autoSend = screen.getByRole("checkbox", { name: /Auto-send after voice input/ })
    expect(autoSend).toBeChecked()
    await user.click(autoSend)
    expect(onChange).toHaveBeenCalledWith("auto_send_after_voice", false)
  })
})

// ── Language selector ────────────────────────────────────────────────────────

describe("VoiceSettingsPopover - language", () => {
  it("reflects the current language and emits onChange on selection", async () => {
    const { onChange, user } = renderPopover({ language: "en-US" })
    await open(user)

    const langSelect = screen.getByDisplayValue("English (US) (en-US)") as HTMLSelectElement
    expect(langSelect).toBeInTheDocument()

    await user.selectOptions(langSelect, "fr-FR")
    expect(onChange).toHaveBeenCalledWith("language", "fr-FR")
  })

  it("renders every common language option", async () => {
    const { user } = renderPopover()
    await open(user)
    // Spot-check a handful spanning the list.
    expect(screen.getByRole("option", { name: "English (UK) (en-GB)" })).toBeInTheDocument()
    expect(screen.getByRole("option", { name: "Japanese (ja-JP)" })).toBeInTheDocument()
    expect(screen.getByRole("option", { name: "Hindi (hi-IN)" })).toBeInTheDocument()
  })
})

// ── Voice selector + filtering ───────────────────────────────────────────────

describe("VoiceSettingsPopover - voice selector", () => {
  it("disables the voice select and shows the unsupported notice when synth is unsupported", async () => {
    wireHook({ supported: false, voices: [] })
    const { user } = renderPopover()
    await open(user)

    // Two selects (Language, Voice). The Voice one carries the disabled attr.
    const selects = screen.getAllByRole("combobox") as HTMLSelectElement[]
    const disabled = selects.find((s) => s.disabled) as HTMLSelectElement
    expect(disabled).toBeTruthy()
    expect(screen.getByText("Read-aloud isn't supported in this browser.")).toBeInTheDocument()
  })

  it("renders an empty voice dropdown (only Browser default) when no voices are available", async () => {
    wireHook({ supported: true, voices: [] })
    const { user } = renderPopover()
    await open(user)

    expect(screen.getByRole("option", { name: "Browser default" })).toBeInTheDocument()
    // No other options inside the Voice select beyond Browser default.
    const browserDefault = screen.getByRole("option", { name: "Browser default" })
    const voiceSelect = browserDefault.closest("select") as HTMLSelectElement
    expect(within(voiceSelect).getAllByRole("option")).toHaveLength(1)
  })

  it("keeps only Google voices, narrows to the language, and labels network voices", async () => {
    wireHook({
      supported: true,
      voices: [
        voice({ name: "Google US English", voiceURI: "g-en", lang: "en-US", localService: false }),
        voice({ name: "Google UK English", voiceURI: "g-gb", lang: "en-GB", localService: true }),
        voice({ name: "Google français", voiceURI: "g-fr", lang: "fr-FR", localService: true }),
        voice({ name: "Microsoft David", voiceURI: "ms-david", lang: "en-US", localService: true }),
      ],
    })
    const { user } = renderPopover({ language: "en-US" })
    await open(user)

    // Microsoft voice is dropped; only the two English Google voices remain.
    expect(screen.getByRole("option", { name: /Google US English \(network\) - en-US/ })).toBeInTheDocument()
    expect(screen.getByRole("option", { name: /Google UK English - en-GB/ })).toBeInTheDocument()
    expect(screen.queryByRole("option", { name: /Microsoft David/ })).not.toBeInTheDocument()
    // French Google voice does not match the en primary tag.
    expect(screen.queryByRole("option", { name: /Google français/ })).not.toBeInTheDocument()
  })

  it("falls back to all Google voices when none match the chosen language", async () => {
    wireHook({
      supported: true,
      voices: [
        voice({ name: "Google français", voiceURI: "g-fr", lang: "fr-FR" }),
        voice({ name: "Google Deutsch", voiceURI: "g-de", lang: "de-DE" }),
      ],
    })
    const { user } = renderPopover({ language: "ja-JP" }) // no Japanese match
    await open(user)

    // No language match → pool (all Google voices) is shown.
    expect(screen.getByRole("option", { name: /Google français - fr-FR/ })).toBeInTheDocument()
    expect(screen.getByRole("option", { name: /Google Deutsch - de-DE/ })).toBeInTheDocument()
  })

  it("falls back to the unfiltered list when there are no Google voices at all", async () => {
    wireHook({
      supported: true,
      voices: [
        voice({ name: "Microsoft Zira", voiceURI: "ms-zira", lang: "en-US" }),
        voice({ name: "Apple Samantha", voiceURI: "apple-sam", lang: "en-US" }),
      ],
    })
    const { user } = renderPopover({ language: "en-US" })
    await open(user)

    // Pool = full list (no Google voices), then narrowed by en → both match.
    expect(screen.getByRole("option", { name: /Microsoft Zira/ })).toBeInTheDocument()
    expect(screen.getByRole("option", { name: /Apple Samantha/ })).toBeInTheDocument()
  })

  it("matches a Google voice via its voiceURI when the name lacks 'google'", async () => {
    wireHook({
      supported: true,
      voices: [
        voice({ name: "Custom Reader", voiceURI: "com.google.tts/custom", lang: "en-US" }),
        voice({ name: "Plain Voice", voiceURI: "plain://v", lang: "en-US" }),
      ],
    })
    const { user } = renderPopover({ language: "en-US" })
    await open(user)

    // Only the URI-matched Google voice survives the isGoogle filter.
    expect(screen.getByRole("option", { name: /Custom Reader/ })).toBeInTheDocument()
    expect(screen.queryByRole("option", { name: /Plain Voice/ })).not.toBeInTheDocument()
  })

  it("emits the selected voiceURI on change", async () => {
    wireHook({
      supported: true,
      voices: [voice({ name: "Google US English", voiceURI: "g-en", lang: "en-US" })],
    })
    const { onChange, user } = renderPopover({ language: "en-US" })
    await open(user)

    const browserDefault = screen.getByRole("option", { name: "Browser default" })
    const voiceSelect = browserDefault.closest("select") as HTMLSelectElement
    await user.selectOptions(voiceSelect, "g-en")
    expect(onChange).toHaveBeenCalledWith("voice_uri", "g-en")
  })

  it("emits null when the Browser default option is chosen", async () => {
    wireHook({
      supported: true,
      voices: [voice({ name: "Google US English", voiceURI: "g-en", lang: "en-US" })],
    })
    const { onChange, user } = renderPopover({ language: "en-US", voice_uri: "g-en" })
    await open(user)

    const browserDefault = screen.getByRole("option", { name: "Browser default" })
    const voiceSelect = browserDefault.closest("select") as HTMLSelectElement
    await user.selectOptions(voiceSelect, "")
    expect(onChange).toHaveBeenCalledWith("voice_uri", null)
  })
})

// ── Purge-non-Google-voice effect ────────────────────────────────────────────

describe("VoiceSettingsPopover - purge persisted non-Google voice", () => {
  it("clears a persisted non-Google voice_uri to null once voices load", async () => {
    wireHook({
      supported: true,
      voices: [voice({ name: "Microsoft David", voiceURI: "ms-david", lang: "en-US" })],
    })
    const onChange = vi.fn()
    render(
      <VoiceSettingsPopover settings={settings({ voice_uri: "ms-david" })} onChange={onChange} />,
    )

    await waitFor(() => expect(onChange).toHaveBeenCalledWith("voice_uri", null))
  })

  it("keeps a persisted Google voice_uri (no purge)", async () => {
    wireHook({
      supported: true,
      voices: [voice({ name: "Google US English", voiceURI: "g-en", lang: "en-US" })],
    })
    const onChange = vi.fn()
    render(<VoiceSettingsPopover settings={settings({ voice_uri: "g-en" })} onChange={onChange} />)

    // Give the effect a tick; it must NOT clear a Google voice.
    await act(async () => { await Promise.resolve() })
    expect(onChange).not.toHaveBeenCalled()
  })

  it("is a no-op when the persisted voice_uri is not in the loaded list", async () => {
    wireHook({
      supported: true,
      voices: [voice({ name: "Google US English", voiceURI: "g-en", lang: "en-US" })],
    })
    const onChange = vi.fn()
    render(<VoiceSettingsPopover settings={settings({ voice_uri: "ghost-uri" })} onChange={onChange} />)

    await act(async () => { await Promise.resolve() })
    expect(onChange).not.toHaveBeenCalled()
  })

  it("is a no-op when there is no persisted voice_uri", async () => {
    wireHook({
      supported: true,
      voices: [voice({ name: "Microsoft David", voiceURI: "ms-david", lang: "en-US" })],
    })
    const onChange = vi.fn()
    render(<VoiceSettingsPopover settings={settings({ voice_uri: null })} onChange={onChange} />)

    await act(async () => { await Promise.resolve() })
    expect(onChange).not.toHaveBeenCalled()
  })

  it("is a no-op while no voices have loaded yet", async () => {
    wireHook({ supported: true, voices: [] })
    const onChange = vi.fn()
    render(<VoiceSettingsPopover settings={settings({ voice_uri: "ms-david" })} onChange={onChange} />)

    await act(async () => { await Promise.resolve() })
    expect(onChange).not.toHaveBeenCalled()
  })
})

// ── Rate / Pitch sliders ─────────────────────────────────────────────────────

describe("VoiceSettingsPopover - sliders", () => {
  it("renders the rate label formatted to 2dp with the × suffix and emits onChange", async () => {
    const { onChange, user } = renderPopover({ rate: 1.25 })
    await open(user)

    expect(screen.getByText("Rate · 1.25×")).toBeInTheDocument()

    // The range inputs have no associated label, so select by DOM order:
    // slider[0] = Rate (min 0.5), slider[1] = Pitch (min 0).
    const rate = screen.getAllByRole("slider")[0] as HTMLInputElement
    expect(rate.min).toBe("0.5")
    expect(rate.value).toBe("1.25")
    // Drive the range input directly (userEvent slider dragging is flaky in jsdom).
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
      setter.call(rate, "1.5")
      rate.dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(onChange).toHaveBeenCalledWith("rate", 1.5)
  })

  it("renders the pitch label formatted to 2dp and emits onChange", async () => {
    const { onChange, user } = renderPopover({ pitch: 0.8 })
    await open(user)

    expect(screen.getByText("Pitch · 0.80")).toBeInTheDocument()

    const pitch = screen.getAllByRole("slider")[1] as HTMLInputElement
    expect(pitch.min).toBe("0")
    expect(pitch.value).toBe("0.8")
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!
      setter.call(pitch, "1.4")
      pitch.dispatchEvent(new Event("input", { bubbles: true }))
    })
    expect(onChange).toHaveBeenCalledWith("pitch", 1.4)
  })

  it("clamps the displayed rate/pitch labels to the provided values", async () => {
    const { user } = renderPopover({ rate: 2, pitch: 0 })
    await open(user)
    expect(screen.getByText("Rate · 2.00×")).toBeInTheDocument()
    expect(screen.getByText("Pitch · 0.00")).toBeInTheDocument()
  })
})

// ── Fully-populated smoke ────────────────────────────────────────────────────

describe("VoiceSettingsPopover - fully populated", () => {
  it("renders all controls together with a Google voice selected and audio playing", async () => {
    wireHook({
      supported: true,
      state: "speaking",
      voices: [voice({ name: "Google US English", voiceURI: "g-en", lang: "en-US", localService: false })],
    })
    const { user } = renderPopover({
      enable_readback: true,
      auto_read_replies: true,
      auto_send_after_voice: true,
      voice_uri: "g-en",
      rate: 1.1,
      pitch: 0.9,
      language: "en-US",
    })
    await open(user)

    // Header + stop button together. ("Voice" = header + voice <label>.)
    expect(screen.getAllByText("Voice")).toHaveLength(2)
    expect(screen.getByRole("button", { name: "Stop audio" })).toBeInTheDocument()
    // Toggles all checked.
    expect(screen.getByRole("checkbox", { name: /Enable read-aloud/ })).toBeChecked()
    expect(screen.getByRole("checkbox", { name: /Auto-read AI replies/ })).toBeChecked()
    expect(screen.getByRole("checkbox", { name: /Auto-send after voice input/ })).toBeChecked()
    // Selected Google voice shows as the chosen option.
    const browserDefault = screen.getByRole("option", { name: "Browser default" })
    const voiceSelect = browserDefault.closest("select") as HTMLSelectElement
    expect(voiceSelect.value).toBe("g-en")
    // Sliders labelled with the supplied values.
    expect(screen.getByText("Rate · 1.10×")).toBeInTheDocument()
    expect(screen.getByText("Pitch · 0.90")).toBeInTheDocument()
  })
})
