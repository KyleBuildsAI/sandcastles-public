/**
 * Coverage for useSandyProvider - the dispatcher hook that routes the four
 * Sandy voice providers to one of two underlying hooks:
 *
 *   gemini-live / openai-realtime  → useSandyVoice  (realtime WS)
 *   elevenlabs / webspeech         → useSandyPipeline (STT+chat+TTS)
 *
 * Both underlying hooks are ALWAYS called (stable hook order); only one is
 * returned. On a provider switch the OUTGOING provider's hook (keyed off the
 * class that was active BEFORE the change, not the freshly-returned one) gets
 * `disconnect("provider-switch")`.
 *
 * Strategy: this is pure dispatch + a teardown effect, so we vi.mock both
 * sibling hooks (./useSandyVoice, ./useSandyPipeline) and return sentinel
 * objects whose identity + spies let us assert (a) which path was returned,
 * (b) what args each underlying hook received, and (c) which hook's
 * disconnect() fired across all four switch directions. No real browser APIs,
 * router, or query client are needed - the dispatcher touches none of them.
 *
 * The test lives in src/chat/voice/__tests__/, so the siblings are one level
 * up: "../useSandyVoice" and "../useSandyPipeline" (same as the module's own
 * "./useSandyVoice" plus the extra ".." for the __tests__ folder).
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"

// ── Mocks for the two underlying hooks ────────────────────────────────────────
//
// Each mock records every (path/provider, opts) call and returns a fresh
// sentinel object carrying a `disconnect` spy and a `kind` tag so the test can
// assert on identity and on which path was returned.

const voiceCalls: Array<{ path: string; opts: unknown }> = []
const pipeCalls: Array<{ provider: string; opts: unknown }> = []

// The latest sentinel each hook returned, so the teardown assertions can find
// the right disconnect spy.
let lastVoice: { kind: "voice"; path: string; disconnect: ReturnType<typeof vi.fn> }
let lastPipe: { kind: "pipe"; provider: string; disconnect: ReturnType<typeof vi.fn> }

// When set, the NEXT-constructed sentinel's disconnect throws (covers the
// try/catch around outgoing.disconnect).
let nextDisconnectThrows = false

vi.mock("../useSandyVoice", () => ({
  useSandyVoice: (path: string, opts: unknown) => {
    voiceCalls.push({ path, opts })
    const willThrow = nextDisconnectThrows
    nextDisconnectThrows = false
    lastVoice = {
      kind: "voice",
      path,
      disconnect: vi.fn(() => {
        if (willThrow) throw new Error("voice disconnect blew up")
      }),
    }
    return lastVoice
  },
}))

vi.mock("../useSandyPipeline", () => ({
  useSandyPipeline: (provider: string, opts: unknown) => {
    pipeCalls.push({ provider, opts })
    const willThrow = nextDisconnectThrows
    nextDisconnectThrows = false
    lastPipe = {
      kind: "pipe",
      provider,
      disconnect: vi.fn(() => {
        if (willThrow) throw new Error("pipe disconnect blew up")
      }),
    }
    return lastPipe
  },
}))

// Imported AFTER the mocks are registered (vi.mock is hoisted, but importing
// here keeps the intent obvious).
import { useSandyProvider, type SandyProviderId, type UseSandyProviderOpts } from "../useSandyProvider"

beforeEach(() => {
  voiceCalls.length = 0
  pipeCalls.length = 0
  nextDisconnectThrows = false
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Dispatch: which underlying hook is returned ───────────────────────────────

describe("useSandyProvider - dispatch", () => {
  it("returns the realtime (voice) hook for gemini-live and passes the live path", () => {
    const { result } = renderHook(() => useSandyProvider("gemini-live"))
    expect(result.current).toBe(lastVoice)
    expect(result.current.kind).toBe("voice")
    // Both hooks are always called (stable hook order).
    expect(voiceCalls).toHaveLength(1)
    expect(pipeCalls).toHaveLength(1)
    expect(voiceCalls[0].path).toBe("/v1/voice/live")
  })

  it("returns the realtime (voice) hook for openai-realtime with its own path", () => {
    const { result } = renderHook(() => useSandyProvider("openai-realtime"))
    expect(result.current).toBe(lastVoice)
    expect(voiceCalls[0].path).toBe("/v1/voice/openai-live")
  })

  it("returns the pipeline hook for elevenlabs and passes the elevenlabs provider", () => {
    const { result } = renderHook(() => useSandyProvider("elevenlabs"))
    expect(result.current).toBe(lastPipe)
    expect(result.current.kind).toBe("pipe")
    expect(pipeCalls[0].provider).toBe("elevenlabs")
    // Non-realtime → livePath falls back to the gemini-live path (dormant voice).
    expect(voiceCalls[0].path).toBe("/v1/voice/live")
  })

  it("returns the pipeline hook for webspeech and passes the webspeech provider", () => {
    const { result } = renderHook(() => useSandyProvider("webspeech"))
    expect(result.current).toBe(lastPipe)
    expect(pipeCalls[0].provider).toBe("webspeech")
    // The dormant voice hook still gets the fallback path.
    expect(voiceCalls[0].path).toBe("/v1/voice/live")
  })
})

// ── Opts threading ────────────────────────────────────────────────────────────

describe("useSandyProvider - opts threading", () => {
  it("forwards the same opts object to BOTH underlying hooks", () => {
    const opts: UseSandyProviderOpts = {
      conversationId: "conv-1",
      onConversationId: vi.fn(),
      onTaskStarted: vi.fn(),
      visualModel: "smart-vision",
    }
    renderHook(() => useSandyProvider("gemini-live", opts))
    expect(voiceCalls[0].opts).toBe(opts)
    expect(pipeCalls[0].opts).toBe(opts)
  })

  it("defaults opts to an empty object when omitted", () => {
    renderHook(() => useSandyProvider("webspeech"))
    expect(voiceCalls[0].opts).toEqual({})
    expect(pipeCalls[0].opts).toEqual({})
  })
})

// ── Teardown on provider switch - all four directions ─────────────────────────
//
// renderHook's rerender flips the provider; the teardown effect disconnects the
// hook of the OUTGOING class (voice when the PRIOR provider was realtime, else
// pipeline). The module updates liveRef/pipeRef BEFORE the teardown effect on
// each commit, so the disconnect fires on the sentinel produced by the render
// AFTER the switch - i.e. the current `lastVoice` / `lastPipe`. We therefore
// read those spies AFTER the rerender. The class that fires (voice vs pipeline)
// is the invariant under test.

describe("useSandyProvider - teardown on switch", () => {
  function renderWith(initial: SandyProviderId) {
    return renderHook(({ provider }: { provider: SandyProviderId }) => useSandyProvider(provider), {
      initialProps: { provider: initial },
    })
  }

  it("does NOT disconnect anything on the initial mount", () => {
    renderWith("gemini-live")
    expect(lastVoice.disconnect).not.toHaveBeenCalled()
    expect(lastPipe.disconnect).not.toHaveBeenCalled()
  })

  it("realtime → realtime: disconnects the voice (outgoing realtime) hook", () => {
    const { rerender } = renderWith("gemini-live")
    rerender({ provider: "openai-realtime" })
    // prevWasRealtime → the voice hook is the one torn down.
    expect(lastVoice.disconnect).toHaveBeenCalledWith("provider-switch")
    expect(lastVoice.disconnect).toHaveBeenCalledTimes(1)
    // The pipeline hook was never the active class → untouched.
    expect(lastPipe.disconnect).not.toHaveBeenCalled()
  })

  it("realtime → pipeline: disconnects the voice (outgoing realtime) hook", () => {
    const { rerender } = renderWith("gemini-live")
    rerender({ provider: "webspeech" })
    expect(lastVoice.disconnect).toHaveBeenCalledWith("provider-switch")
    expect(lastPipe.disconnect).not.toHaveBeenCalled()
  })

  it("pipeline → realtime: disconnects the pipeline (outgoing) hook", () => {
    const { rerender } = renderWith("webspeech")
    rerender({ provider: "gemini-live" })
    expect(lastPipe.disconnect).toHaveBeenCalledWith("provider-switch")
    expect(lastVoice.disconnect).not.toHaveBeenCalled()
  })

  it("pipeline → pipeline: disconnects the pipeline (outgoing) hook", () => {
    const { rerender } = renderWith("webspeech")
    rerender({ provider: "elevenlabs" })
    expect(lastPipe.disconnect).toHaveBeenCalledWith("provider-switch")
    expect(lastVoice.disconnect).not.toHaveBeenCalled()
  })

  it("does not re-run the teardown when the provider prop is unchanged across a rerender", () => {
    const { rerender } = renderWith("gemini-live")
    // Rerender with the SAME provider → early return, no disconnect on either.
    rerender({ provider: "gemini-live" })
    expect(lastVoice.disconnect).not.toHaveBeenCalled()
    expect(lastPipe.disconnect).not.toHaveBeenCalled()
  })

  it("swallows a throwing disconnect on the outgoing hook (fire-and-forget)", () => {
    const { rerender } = renderWith("gemini-live")
    // Arm the NEXT-constructed voice sentinel's disconnect to throw - that is
    // the one the teardown will call after the switch - exercising the
    // try/catch around outgoing.disconnect.
    nextDisconnectThrows = true
    expect(() => rerender({ provider: "openai-realtime" })).not.toThrow()
    expect(lastVoice.disconnect).toHaveBeenCalledWith("provider-switch")
  })

  it("handles a multi-step switch chain (rt → pipe → rt) tearing down the right class each time", () => {
    const { rerender } = renderWith("gemini-live")

    // rt → pipe: the OUTGOING class is realtime → voice hook torn down.
    rerender({ provider: "elevenlabs" })
    expect(lastVoice.disconnect).toHaveBeenCalledWith("provider-switch")
    expect(lastPipe.disconnect).not.toHaveBeenCalled()

    // pipe → rt: the OUTGOING class is now pipeline → pipeline hook torn down.
    rerender({ provider: "openai-realtime" })
    expect(lastPipe.disconnect).toHaveBeenCalledWith("provider-switch")
  })
})
