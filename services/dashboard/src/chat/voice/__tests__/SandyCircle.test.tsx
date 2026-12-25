/**
 * Coverage for SandyCircle - the live visual core of the Sandy overlay.
 *
 * SandyCircle is a default-export COMPONENT that DISPATCHES on `variant` to one
 * of four sub-components, all driven by the SAME inputs (voice state + a
 * levelsRef + theme tokens + size):
 *   - liquid-orb     (DOM + CSS vars set every rAF frame)
 *   - aurora-flow    (DOM + CSS vars set every rAF frame)
 *   - spectrum-ring  (canvas 2d; concentric core glow + 72 reactive bars)
 *   - particle-field (canvas 2d; projected rotating point cloud)
 *
 * jsdom ships none of the animation/canvas surface these touch, so we stub:
 *   - requestAnimationFrame / cancelAnimationFrame - rAF only RECORDS the frame
 *     callback (the real loops self-reschedule), so a test drives N frames by
 *     hand inside act() via runFrames(); cancelAnimationFrame is a spy.
 *   - HTMLCanvasElement.prototype.getContext - returns a chainable 2d-context
 *     stub recording every draw call so we can both assert and exercise the
 *     drawing branches; one test makes it return null to hit the early-return.
 *   - window.devicePixelRatio - drives the dpr = min(2, dpr || 1) math.
 *
 * The DOM styles set inline CSS variables (--e/--breath/--spin1/--spin2), so we
 * read those off the root element to prove the frame loop ran and that the
 * targetLevel / breathPeriod / spin math executed for each state.
 *
 * The exported pure helpers (CIRCLE_STYLES table) and the component's full
 * variant + state matrix are covered. No react-router / react-query / api here -
 * every input is a prop, so no providers and no module mocks. The test lives in
 * src/chat/voice/__tests__/, so the component is "../SandyCircle".
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, act } from "@testing-library/react"
import SandyCircle, { CIRCLE_STYLES, type SandyCircleStyle } from "../SandyCircle"

// Mirror the (type-only) shapes the component imports from its siblings so the
// test stays self-contained and we don't depend on those modules at runtime.
type SandyVoiceState = "idle" | "connecting" | "listening" | "thinking" | "speaking" | "error"
interface SandyLevels {
  micRms: number
  playbackLevel: number
}
interface SandyThemeTokens {
  glow: string
  core: string
  ring: string
  accent: string
}

const TOKENS: SandyThemeTokens = {
  glow: "#f5b400",
  core: "#fde68a",
  ring: "#a16207",
  accent: "#fde68a",
}

// ── rAF capture-and-drive ─────────────────────────────────────────────────────
//
// The component's tick() re-schedules itself with requestAnimationFrame(tick).
// If our stub re-invoked the callback synchronously it would recurse forever,
// so the stub ONLY records the latest callback; runFrames() pumps it by hand.

let rafCallbacks: FrameRequestCallback[] = []
let cancelSpy: ReturnType<typeof vi.fn>
let nowMs = 0

function installRaf() {
  rafCallbacks = []
  nowMs = 0
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length // non-zero handle
    }),
  )
  cancelSpy = vi.fn()
  vi.stubGlobal("cancelAnimationFrame", cancelSpy)
}

/** Drive `n` animation frames, advancing the clock between each.
 *
 * The component captures `last = performance.now()` at mount, then computes
 * dt = (frameTime - last). For dt to be a small POSITIVE value (so the spin /
 * energy math accumulates the way it does in a real browser) our synthetic
 * frame timestamps must START above the real performance.now(). We seed nowMs
 * lazily from performance.now() on the first frame and step forward. */
function runFrames(n = 1, dtMs = 16) {
  if (nowMs === 0) nowMs = performance.now()
  for (let i = 0; i < n; i++) {
    const cb = rafCallbacks[rafCallbacks.length - 1]
    if (!cb) throw new Error("no rAF frame was scheduled")
    nowMs += dtMs
    act(() => {
      cb(nowMs)
    })
  }
}

// ── canvas 2d context stub ────────────────────────────────────────────────────
//
// Records every draw call. SpectrumRing + ParticleField draw concentric glow
// discs and many bars/points per frame; we just need the calls not to throw and
// to be observable so the drawing branches are genuinely executed.

interface Ctx2DStub {
  scale: ReturnType<typeof vi.fn>
  clearRect: ReturnType<typeof vi.fn>
  beginPath: ReturnType<typeof vi.fn>
  arc: ReturnType<typeof vi.fn>
  fill: ReturnType<typeof vi.fn>
  moveTo: ReturnType<typeof vi.fn>
  lineTo: ReturnType<typeof vi.fn>
  stroke: ReturnType<typeof vi.fn>
  globalCompositeOperation: string
  fillStyle: string
  strokeStyle: string
  lineWidth: number
  lineCap: string
}

let ctx2d: Ctx2DStub | null = null
let getContextReturnsNull = false
let getContextSpy: ReturnType<typeof vi.fn>

function makeCtx(): Ctx2DStub {
  return {
    scale: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    globalCompositeOperation: "source-over",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 0,
    lineCap: "",
  }
}

let originalGetContext: typeof HTMLCanvasElement.prototype.getContext

function installCanvas() {
  ctx2d = null
  getContextReturnsNull = false
  originalGetContext = HTMLCanvasElement.prototype.getContext
  getContextSpy = vi.fn(function (this: HTMLCanvasElement, kind: string) {
    if (getContextReturnsNull) return null
    if (kind === "2d") {
      ctx2d = makeCtx()
      return ctx2d as unknown as CanvasRenderingContext2D
    }
    return null
  })
  HTMLCanvasElement.prototype.getContext =
    getContextSpy as unknown as typeof HTMLCanvasElement.prototype.getContext
}

// ── render helper ─────────────────────────────────────────────────────────────

interface Opts {
  state?: SandyVoiceState
  variant?: SandyCircleStyle | undefined
  levels?: SandyLevels
  size?: number
  tokens?: SandyThemeTokens
}

function makeLevelsRef(levels: SandyLevels) {
  return { current: { levels } }
}

function renderCircle(opts: Opts = {}) {
  const levels = opts.levels ?? { micRms: 0.2, playbackLevel: 0.4 }
  const levelsRef = makeLevelsRef(levels)
  const view = render(
    <SandyCircle
      state={opts.state ?? "idle"}
      levelsRef={levelsRef}
      tokens={opts.tokens ?? TOKENS}
      size={opts.size ?? 120}
      variant={opts.variant}
    />,
  )
  return { ...view, levelsRef }
}

beforeEach(() => {
  installRaf()
  installCanvas()
  // Default DPR; individual tests override to exercise the dpr math.
  Object.defineProperty(window, "devicePixelRatio", {
    configurable: true,
    writable: true,
    value: 2,
  })
})

afterEach(() => {
  HTMLCanvasElement.prototype.getContext = originalGetContext
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// ── Exported table ─────────────────────────────────────────────────────────────

describe("CIRCLE_STYLES", () => {
  it("lists all four styles with id/label/desc and ids matching the union", () => {
    const ids = CIRCLE_STYLES.map((s) => s.id)
    expect(ids).toEqual(["liquid-orb", "aurora-flow", "spectrum-ring", "particle-field"])
    for (const s of CIRCLE_STYLES) {
      expect(typeof s.label).toBe("string")
      expect(s.label.length).toBeGreaterThan(0)
      expect(typeof s.desc).toBe("string")
      expect(s.desc.length).toBeGreaterThan(0)
    }
  })
})

// ── Dispatcher → DOM variants (liquid-orb / aurora-flow) ────────────────────────

describe("SandyCircle - DOM variants", () => {
  it("defaults to liquid-orb and renders the sphere/plasma/rim sub-elements", () => {
    const { container } = renderCircle({ variant: undefined })
    const root = container.querySelector(".sandy-lo") as HTMLElement
    expect(root).toBeTruthy()
    expect(root.getAttribute("aria-hidden")).toBe("true")
    expect(root.getAttribute("data-state")).toBe("idle")
    expect(root.querySelector(".sandy-lo-bloom")).toBeTruthy()
    expect(root.querySelector(".sandy-lo-sphere")).toBeTruthy()
    expect(root.querySelector(".sandy-lo-p1")).toBeTruthy()
    expect(root.querySelector(".sandy-lo-p2")).toBeTruthy()
    expect(root.querySelector(".sandy-lo-spec")).toBeTruthy()
    expect(root.querySelector(".sandy-lo-rim")).toBeTruthy()
    // pointer-events:none so the ancestor button receives taps.
    expect(root.style.pointerEvents).toBe("none")
    // Theme tokens flow in as CSS variables.
    expect(root.style.getPropertyValue("--acc")).toBe(TOKENS.accent)
    expect(root.style.getPropertyValue("--glow")).toBe(TOKENS.glow)
    expect(root.style.getPropertyValue("--core")).toBe(TOKENS.core)
    // Size applied to the box.
    expect(root.style.width).toBe("120px")
    expect(root.style.height).toBe("120px")
  })

  it("liquid-orb writes --e/--breath/--spin1/--spin2 once frames are driven", () => {
    const { container } = renderCircle({ variant: "liquid-orb", state: "listening" })
    const root = container.querySelector(".sandy-lo") as HTMLElement
    // Before any frame, the CSS vars are unset.
    expect(root.style.getPropertyValue("--spin1")).toBe("")

    runFrames(3)

    expect(root.style.getPropertyValue("--e")).not.toBe("")
    expect(root.style.getPropertyValue("--breath")).not.toBe("")
    // listening micRms 0.2 * 3.2 = 0.64 target → energy eases up above 0.
    expect(Number(root.style.getPropertyValue("--e"))).toBeGreaterThan(0)
    // spin1 accumulates positive deg, spin2 negative deg.
    expect(root.style.getPropertyValue("--spin1")).toMatch(/deg$/)
    expect(parseFloat(root.style.getPropertyValue("--spin1"))).toBeGreaterThan(0)
    expect(parseFloat(root.style.getPropertyValue("--spin2"))).toBeLessThan(0)
  })

  it("liquid-orb in thinking state adds the extra spin term (think branch)", () => {
    const { container } = renderCircle({ variant: "liquid-orb", state: "thinking" })
    const root = container.querySelector(".sandy-lo") as HTMLElement
    expect(root.getAttribute("data-state")).toBe("thinking")
    runFrames(4)
    // thinking → targetLevel 0.42 and the +26/-18 think spin terms run.
    expect(Number(root.style.getPropertyValue("--e"))).toBeGreaterThan(0)
    expect(parseFloat(root.style.getPropertyValue("--spin1"))).toBeGreaterThan(0)
  })

  it("renders aurora-flow with its four morphing blobs and drives its frame loop", () => {
    const { container } = renderCircle({ variant: "aurora-flow", state: "speaking" })
    const root = container.querySelector(".sandy-af") as HTMLElement
    expect(root).toBeTruthy()
    expect(root.getAttribute("data-state")).toBe("speaking")
    expect(root.querySelectorAll(".sandy-af-blob")).toHaveLength(4)
    expect(root.querySelector(".sandy-af-b1")).toBeTruthy()
    expect(root.querySelector(".sandy-af-b4")).toBeTruthy()

    runFrames(3)
    // speaking playbackLevel 0.4 * 1.25 = 0.5 target → energy rises.
    expect(Number(root.style.getPropertyValue("--e"))).toBeGreaterThan(0)
    expect(root.style.getPropertyValue("--breath")).not.toBe("")
  })

  it("aurora-flow connecting state carries the data-state for the agitated-morph CSS", () => {
    const { container } = renderCircle({ variant: "aurora-flow", state: "connecting" })
    const root = container.querySelector(".sandy-af") as HTMLElement
    expect(root.getAttribute("data-state")).toBe("connecting")
    runFrames(2)
    // connecting → targetLevel 0.3 → energy > 0.
    expect(Number(root.style.getPropertyValue("--e"))).toBeGreaterThan(0)
  })
})

// ── Dispatcher → canvas variants (spectrum-ring / particle-field) ───────────────

describe("SandyCircle - canvas variants", () => {
  it("spectrum-ring acquires a 2d context, sizes the canvas by dpr, and draws each frame", () => {
    const { container } = renderCircle({ variant: "spectrum-ring", state: "listening", size: 100 })
    const canvas = container.querySelector("canvas") as HTMLCanvasElement
    expect(canvas).toBeTruthy()
    expect(canvas.getAttribute("aria-hidden")).toBe("true")
    expect(getContextSpy).toHaveBeenCalledWith("2d")
    // dpr=2, size=100 → backing store 200x200, ctx.scale(2,2).
    expect(canvas.width).toBe(200)
    expect(canvas.height).toBe(200)
    expect(ctx2d!.scale).toHaveBeenCalledWith(2, 2)

    runFrames(2)
    expect(ctx2d!.clearRect).toHaveBeenCalled()
    // Concentric core discs (arc+fill) and reactive bars (stroke) both ran.
    expect(ctx2d!.arc).toHaveBeenCalled()
    expect(ctx2d!.fill).toHaveBeenCalled()
    expect(ctx2d!.stroke).toHaveBeenCalled()
    // lighter compositing for additive glow.
    expect(ctx2d!.globalCompositeOperation).toBe("lighter")
  })

  it("spectrum-ring thinking state runs the sweep-boost bar-highlight branch", () => {
    renderCircle({ variant: "spectrum-ring", state: "thinking", size: 80 })
    // Several frames so `sweep` advances and the boost window catches some bars.
    runFrames(6)
    expect(ctx2d!.stroke).toHaveBeenCalled()
    // 72 bars stroked per frame → many stroke calls.
    expect(ctx2d!.stroke.mock.calls.length).toBeGreaterThan(72)
  })

  it("particle-field acquires a 2d context and draws the projected point cloud", () => {
    const { container } = renderCircle({ variant: "particle-field", state: "speaking", size: 140 })
    const canvas = container.querySelector("canvas") as HTMLCanvasElement
    expect(canvas).toBeTruthy()
    expect(getContextSpy).toHaveBeenCalledWith("2d")
    runFrames(2)
    expect(ctx2d!.clearRect).toHaveBeenCalled()
    // 150 particles + 3 glow discs → many arc/fill calls per frame.
    expect(ctx2d!.arc.mock.calls.length).toBeGreaterThan(150)
    expect(ctx2d!.fill).toHaveBeenCalled()
  })

  it("particle-field thinking state runs the higher-jitter rotation branch", () => {
    renderCircle({ variant: "particle-field", state: "thinking", size: 120 })
    runFrames(4)
    // depth>0.6 picks tokens.core, else accent - both colour branches reached
    // across the 150 points; just assert the loop ran without throwing.
    expect(ctx2d!.fill).toHaveBeenCalled()
  })

  it("falls back to dpr=1 sizing when devicePixelRatio is undefined", () => {
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      writable: true,
      value: undefined,
    })
    const { container } = renderCircle({ variant: "spectrum-ring", size: 64 })
    const canvas = container.querySelector("canvas") as HTMLCanvasElement
    // dpr = min(2, undefined || 1) = 1 → backing store equals CSS size.
    expect(canvas.width).toBe(64)
    expect(canvas.height).toBe(64)
    expect(ctx2d!.scale).toHaveBeenCalledWith(1, 1)
  })

  it("caps dpr at 2 even on a high-density display", () => {
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      writable: true,
      value: 3,
    })
    const { container } = renderCircle({ variant: "particle-field", size: 50 })
    const canvas = container.querySelector("canvas") as HTMLCanvasElement
    // min(2, 3) = 2 → 50*2 = 100.
    expect(canvas.width).toBe(100)
    expect(ctx2d!.scale).toHaveBeenCalledWith(2, 2)
  })

  it("bails out cleanly when getContext returns null (no 2d support)", () => {
    getContextReturnsNull = true
    const { container } = renderCircle({ variant: "spectrum-ring" })
    const canvas = container.querySelector("canvas") as HTMLCanvasElement
    expect(canvas).toBeTruthy()
    // Effect returns early → no rAF frame scheduled, nothing to draw.
    expect(rafCallbacks).toHaveLength(0)
    // Driving (none) does not blow up.
    expect(() => runFrames(0)).not.toThrow()
  })
})

// ── State → energy matrix (covers targetLevel + breathPeriod branches) ──────────

describe("SandyCircle - state → energy matrix (liquid-orb)", () => {
  function energyAfterFrames(state: SandyVoiceState, levels: SandyLevels) {
    const { container } = renderCircle({ variant: "liquid-orb", state, levels })
    const root = container.querySelector(".sandy-lo") as HTMLElement
    runFrames(5)
    return Number(root.style.getPropertyValue("--e"))
  }

  it("idle eases energy toward 0 (default breath period)", () => {
    const e = energyAfterFrames("idle", { micRms: 0, playbackLevel: 0 })
    expect(e).toBeCloseTo(0, 5)
  })

  it("listening scales energy by micRms*3.2 and clamps at 1", () => {
    // micRms 1.0 * 3.2 = 3.2 → clamped to 1; energy eases up toward 1.
    const e = energyAfterFrames("listening", { micRms: 1, playbackLevel: 0 })
    expect(e).toBeGreaterThan(0)
    expect(e).toBeLessThanOrEqual(1)
  })

  it("speaking scales energy by playbackLevel*1.25 and clamps at 1", () => {
    // playbackLevel 1.0 * 1.25 = 1.25 → clamped to 1.
    const e = energyAfterFrames("speaking", { micRms: 0, playbackLevel: 1 })
    expect(e).toBeGreaterThan(0)
    expect(e).toBeLessThanOrEqual(1)
  })

  it("thinking holds a steady mid pulse (~0.42 target)", () => {
    const e = energyAfterFrames("thinking", { micRms: 0, playbackLevel: 0 })
    // Eases toward 0.42; after a few frames it is positive but below target.
    expect(e).toBeGreaterThan(0)
    expect(e).toBeLessThan(0.42)
  })

  it("connecting eases toward 0.3", () => {
    const e = energyAfterFrames("connecting", { micRms: 0, playbackLevel: 0 })
    expect(e).toBeGreaterThan(0)
    expect(e).toBeLessThan(0.3)
  })

  it("error state behaves like the default (idle) energy of 0", () => {
    const e = energyAfterFrames("error", { micRms: 0.9, playbackLevel: 0.9 })
    // 'error' hits the switch default → target 0, regardless of levels.
    expect(e).toBeCloseTo(0, 5)
  })
})

// ── hexToRgba branches (via spectrum-ring fillStyle/strokeStyle output) ─────────
//
// hexToRgba is internal; we exercise its branches by feeding tokens with
// 6-digit, 3-digit shorthand, and invalid hex, then driving a frame so the
// canvas stub captures the converted style strings.

describe("SandyCircle - colour conversion (hexToRgba branches)", () => {
  it("converts 6-digit hex tokens to rgba() strings", () => {
    renderCircle({
      variant: "spectrum-ring",
      state: "listening",
      tokens: { glow: "#112233", core: "#445566", ring: "#000000", accent: "#778899" },
    })
    runFrames(1)
    // Last style set should be an rgba() produced by hexToRgba.
    expect(ctx2d!.strokeStyle).toMatch(/^rgba\(\d+,\d+,\d+,/)
    expect(ctx2d!.fillStyle).toMatch(/^rgba\(\d+,\d+,\d+,/)
  })

  it("expands 3-digit shorthand hex (e.g. #abc) before converting", () => {
    renderCircle({
      variant: "particle-field",
      state: "speaking",
      tokens: { glow: "#abc", core: "#0f0", ring: "#123", accent: "#f0f" },
    })
    runFrames(1)
    // #abc → aabbcc → rgba(170,187,204,..). Just prove a valid rgba came out.
    expect(ctx2d!.fillStyle).toMatch(/^rgba\(\d+,\d+,\d+,/)
  })

  it("falls back to the raw token when the hex is unparseable", () => {
    renderCircle({
      variant: "spectrum-ring",
      state: "speaking",
      tokens: { glow: "notacolor", core: "alsobad", ring: "x", accent: "garbage" },
    })
    // Number.isNaN(parseInt) → returns the raw token string (the NaN branch).
    expect(() => runFrames(1)).not.toThrow()
    // strokeStyle ends up one of the raw fallback strings, not an rgba().
    expect(["notacolor", "alsobad", "garbage"]).toContain(ctx2d!.strokeStyle)
  })

  it("uses an rgba(255,255,255,a) fallback when a token is an empty string", () => {
    renderCircle({
      variant: "spectrum-ring",
      state: "listening",
      // Empty hex → (hex||"") "" → parseInt("",16) NaN → returns hex||rgba white.
      tokens: { glow: "", core: "", ring: "", accent: "" },
    })
    expect(() => runFrames(1)).not.toThrow()
    // Empty string ('' || rgba) → the white rgba fallback.
    expect(ctx2d!.strokeStyle).toMatch(/^rgba\(255,255,255,/)
  })
})

// ── Cleanup + live swap ─────────────────────────────────────────────────────────

describe("SandyCircle - lifecycle", () => {
  it("cancels its animation frame on unmount (DOM variant)", () => {
    const { unmount } = renderCircle({ variant: "liquid-orb" })
    runFrames(1)
    unmount()
    expect(cancelSpy).toHaveBeenCalled()
  })

  it("cancels its animation frame on unmount (canvas variant)", () => {
    const { unmount } = renderCircle({ variant: "spectrum-ring" })
    runFrames(1)
    unmount()
    expect(cancelSpy).toHaveBeenCalled()
  })

  it("remounts a fresh subtree on a live variant swap (key change)", () => {
    const levelsRef = makeLevelsRef({ micRms: 0.1, playbackLevel: 0.1 })
    const { container, rerender } = render(
      <SandyCircle state="idle" levelsRef={levelsRef} tokens={TOKENS} size={90} variant="liquid-orb" />,
    )
    expect(container.querySelector(".sandy-lo")).toBeTruthy()
    expect(container.querySelector("canvas")).toBeNull()

    // Swap to a canvas style: the old DOM root unmounts, a canvas mounts.
    rerender(
      <SandyCircle state="idle" levelsRef={levelsRef} tokens={TOKENS} size={90} variant="particle-field" />,
    )
    expect(container.querySelector(".sandy-lo")).toBeNull()
    expect(container.querySelector("canvas")).toBeTruthy()

    // And back to a different DOM style.
    rerender(
      <SandyCircle state="idle" levelsRef={levelsRef} tokens={TOKENS} size={90} variant="aurora-flow" />,
    )
    expect(container.querySelector("canvas")).toBeNull()
    expect(container.querySelector(".sandy-af")).toBeTruthy()
  })

  it("reads live amplitude from the mutable levelsRef on each frame", () => {
    const levelsRef = makeLevelsRef({ micRms: 0, playbackLevel: 0 })
    const { container } = render(
      <SandyCircle state="listening" levelsRef={levelsRef} tokens={TOKENS} size={110} variant="liquid-orb" />,
    )
    const root = container.querySelector(".sandy-lo") as HTMLElement

    runFrames(2)
    const eLow = Number(root.style.getPropertyValue("--e"))

    // Mutate the ref in place (the component reads levelsRef.current.levels live).
    levelsRef.current.levels = { micRms: 1, playbackLevel: 0 }
    runFrames(6)
    const eHigh = Number(root.style.getPropertyValue("--e"))

    expect(eHigh).toBeGreaterThan(eLow)
  })
})
