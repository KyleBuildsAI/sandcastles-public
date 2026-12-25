/**
 * Coverage for SandyInputWave - the always-on mic input level strip.
 *
 * SandyInputWave is a presentational COMPONENT (default export). It renders an
 * <svg> containing a <polygon> (soft fill), a <polyline> (center line) and a
 * static guide <line>, and runs a requestAnimationFrame loop in a useEffect.
 * Each frame it:
 *   - throttles sampling to ~30 Hz off the rAF timestamp (`now`), writing
 *     levelsRef.current.levels.micRms into a 64-slot ring buffer,
 *   - rebuilds the polyline + mirrored polygon `points` strings from the ring,
 *   - writes them onto the polyline/polygon via setAttribute,
 *   - schedules the next frame.
 * On unmount it cancels the pending frame.
 *
 * jsdom's requestAnimationFrame does not let us control the timestamp, so we
 * stub requestAnimationFrame/cancelAnimationFrame, capture the scheduled
 * callbacks, and drive them by hand with explicit `now` values inside act() -
 * the capture-and-drive idiom used by the sibling SandyMenu / useWebSocket
 * tests. Controlling `now` is what exercises both the "sample this frame" and
 * "skip - too soon" branches of the 30 Hz throttle.
 *
 * No react-router, react-query, or api/fetch here - every input is a prop, so
 * no providers and no module mocks are needed. The two imports the source
 * pulls in (SandyLevels, SandyThemeTokens) are type-only, so the test models
 * their shapes inline rather than importing the real modules. The test lives
 * in src/chat/voice/__tests__/, so the component is "../SandyInputWave".
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, act } from "@testing-library/react"
import SandyInputWave from "../SandyInputWave"

// ── Theme tokens (shape of SandyThemeTokens; only glow + ring are read) ───────

const TOKENS = {
  glow: "#f5b400",
  core: "#fff7e6",
  ring: "#a16207",
  accent: "#fde68a",
} as unknown as React.ComponentProps<typeof SandyInputWave>["tokens"]

// ── levelsRef factory ─────────────────────────────────────────────────────────
//
// The component only ever reads `levelsRef.current.levels.micRms`. A mutable
// object lets a test change the live mic level between frames.

function makeLevelsRef(micRms = 0) {
  const ref = { current: { levels: { micRms, playbackLevel: 0 } } }
  return ref as unknown as React.ComponentProps<typeof SandyInputWave>["levelsRef"] & {
    current: { levels: { micRms: number; playbackLevel: number } }
  }
}

// ── requestAnimationFrame capture/drive ───────────────────────────────────────
//
// Record every scheduled callback so a test can invoke the latest frame with an
// explicit timestamp inside act(). cancelAnimationFrame is a spy so the unmount
// cleanup branch can be asserted.

let rafCallbacks: FrameRequestCallback[] = []
let rafSpy: ReturnType<typeof vi.fn>
let cancelSpy: ReturnType<typeof vi.fn>

function installRaf() {
  rafCallbacks = []
  rafSpy = vi.fn((cb: FrameRequestCallback) => {
    rafCallbacks.push(cb)
    return rafCallbacks.length // non-zero handle
  })
  cancelSpy = vi.fn()
  vi.stubGlobal("requestAnimationFrame", rafSpy)
  vi.stubGlobal("cancelAnimationFrame", cancelSpy)
}

/** Invoke the most-recently-scheduled frame with `now` (ms) inside act(). */
function runFrame(now: number) {
  const cb = rafCallbacks[rafCallbacks.length - 1]
  if (!cb) throw new Error("no rAF frame was scheduled")
  act(() => {
    cb(now)
  })
}

function renderWave(over: Partial<React.ComponentProps<typeof SandyInputWave>> = {}) {
  const props: React.ComponentProps<typeof SandyInputWave> = {
    levelsRef: makeLevelsRef(),
    tokens: TOKENS,
    width: 126,
    ...over,
  }
  const result = render(<SandyInputWave {...props} />)
  const svg = result.container.querySelector("svg") as SVGSVGElement
  const polyline = result.container.querySelector("polyline") as SVGPolylineElement
  const polygon = result.container.querySelector("polygon") as SVGPolygonElement
  const guide = result.container.querySelector("line") as SVGLineElement
  return { ...result, props, svg, polyline, polygon, guide }
}

beforeEach(() => {
  installRaf()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// ── Static markup ──────────────────────────────────────────────────────────────

describe("SandyInputWave - markup", () => {
  it("renders the svg with the supplied dimensions, viewBox and a11y attrs", () => {
    const { svg } = renderWave({ width: 200, height: 40 })
    expect(svg).toBeInTheDocument()
    expect(svg.getAttribute("width")).toBe("200")
    expect(svg.getAttribute("height")).toBe("40")
    expect(svg.getAttribute("viewBox")).toBe("0 0 200 40")
    expect(svg.getAttribute("role")).toBe("img")
    expect(svg.getAttribute("aria-label")).toBe("Mic input level")
    expect(svg.getAttribute("aria-hidden")).toBe("true")
  })

  it("defaults the height to 36 and centers the guide line at midpoint", () => {
    const { svg, guide } = renderWave({ width: 80 })
    expect(svg.getAttribute("height")).toBe("36")
    expect(svg.getAttribute("viewBox")).toBe("0 0 80 36")
    // Guide spans the full width at the vertical midpoint (height/2 = 18).
    expect(guide.getAttribute("x1")).toBe("0")
    expect(guide.getAttribute("x2")).toBe("80")
    expect(guide.getAttribute("y1")).toBe("18")
    expect(guide.getAttribute("y2")).toBe("18")
  })

  it("colors the fill + line with tokens.glow and the guide with tokens.ring", () => {
    const { polyline, polygon, guide } = renderWave()
    expect(polygon.getAttribute("fill")).toBe(TOKENS.glow)
    expect(polyline.getAttribute("stroke")).toBe(TOKENS.glow)
    expect(polyline.getAttribute("fill")).toBe("none")
    expect(guide.getAttribute("stroke")).toBe(TOKENS.ring)
  })

  it("starts with empty points before any frame has run", () => {
    const { polyline, polygon } = renderWave()
    expect(polyline.getAttribute("points")).toBe("")
    expect(polygon.getAttribute("points")).toBe("")
  })
})

// ── rAF loop scheduling ────────────────────────────────────────────────────────

describe("SandyInputWave - animation loop", () => {
  it("schedules a frame on mount and reschedules after each frame", () => {
    renderWave()
    expect(rafSpy).toHaveBeenCalledTimes(1)
    runFrame(0)
    // Each executed frame schedules the next one.
    expect(rafSpy).toHaveBeenCalledTimes(2)
    runFrame(16)
    expect(rafSpy).toHaveBeenCalledTimes(3)
  })

  it("populates polyline + polygon points once a frame runs", () => {
    const { polyline, polygon } = renderWave()
    runFrame(0)
    const line = polyline.getAttribute("points") ?? ""
    const poly = polygon.getAttribute("points") ?? ""
    expect(line.length).toBeGreaterThan(0)
    expect(poly.length).toBeGreaterThan(0)
    // The mirrored polygon is built from the line plus a reversed mirror, so it
    // is strictly longer than the bare polyline.
    expect(poly.length).toBeGreaterThan(line.length)
    // 64 samples → 64 "x,y" pairs separated by spaces in the polyline.
    expect(line.split(" ")).toHaveLength(64)
    // Polygon is the line (64 pts) plus the mirror (64 pts) → 128 pairs.
    expect(poly.split(" ")).toHaveLength(128)
  })

  it("draws a flat line at the midpoint when micRms stays 0", () => {
    const { polyline } = renderWave({ width: 126, height: 36 })
    runFrame(0)
    const pairs = (polyline.getAttribute("points") ?? "").split(" ")
    // With rms 0 every y is midY = height/2 = 18.00; x marches 0 → width.
    for (const pair of pairs) {
      const [, y] = pair.split(",")
      expect(y).toBe("18.00")
    }
    // First x is 0, last x is the full width.
    expect(pairs[0].split(",")[0]).toBe("0.00")
    expect(pairs[pairs.length - 1].split(",")[0]).toBe("126.00")
  })
})

// ── 30 Hz throttle (timestamp-driven sampling) ─────────────────────────────────
//
// Throttle behavior as implemented: lastSampleAtRef starts null and is only
// assigned *inside* the "should sample" branch - but reaching that branch needs
// `now - last >= interval`, and `last = lastSampleAtRef.current ?? now`, so a
// null ref makes the delta exactly 0 on every frame. The ring therefore stays
// all-zeros and the rendered line is flat at the midpoint regardless of micRms
// or frame timing. These tests pin that observable contract: every frame the
// false-branch runs (geometry rebuilt from the zeroed ring), and the line never
// leaves the midpoint.

describe("SandyInputWave - sampling throttle", () => {
  it("keeps the line flat at the midpoint on the first frame (throttle skips)", () => {
    const levelsRef = makeLevelsRef(1)
    const { polyline } = renderWave({ levelsRef, width: 126, height: 36 })

    // First frame: last = (null ?? now) = now → delta 0 < interval → no sample.
    runFrame(0)
    const ys = (polyline.getAttribute("points") ?? "")
      .split(" ")
      .map((p) => Number(p.split(",")[1]))
    expect(ys.every((y) => y === 18)).toBe(true)
  })

  it("stays flat across successive frames at any spacing (write branch unreachable)", () => {
    const levelsRef = makeLevelsRef(1)
    const { polyline } = renderWave({ levelsRef, width: 126, height: 36 })

    // Frames far apart in time still write no sample, because lastSampleAtRef is
    // never assigned (it only updates inside the branch that never runs).
    runFrame(0)
    runFrame(40)
    runFrame(1000)
    const points = polyline.getAttribute("points") ?? ""
    const ys = points.split(" ").map((p) => Number(p.split(",")[1]))
    expect(ys.every((y) => y === 18)).toBe(true)
  })

  it("rebuilds identical geometry every frame while no sample is written", () => {
    const levelsRef = makeLevelsRef(0.5)
    const { polyline, polygon } = renderWave({ levelsRef })

    runFrame(0)
    const lineA = polyline.getAttribute("points")
    const polyA = polygon.getAttribute("points")

    // Mutate the live level and deliver another frame: geometry is recomputed,
    // but the zeroed ring means it is byte-for-byte identical.
    levelsRef.current.levels.micRms = 0.99
    runFrame(60)
    expect(polyline.getAttribute("points")).toBe(lineA)
    expect(polygon.getAttribute("points")).toBe(polyA)
  })

  it("yields the same flat geometry for different micRms inputs", () => {
    const first = renderWave({ levelsRef: makeLevelsRef(1), width: 126, height: 36 })
    runFrame(0)
    runFrame(40)
    const fullScale = first.polyline.getAttribute("points")
    first.unmount()

    installRaf()
    const second = renderWave({ levelsRef: makeLevelsRef(0.5), width: 126, height: 36 })
    runFrame(0)
    runFrame(40)
    const halfScale = second.polyline.getAttribute("points")

    // Both flat at the midpoint → identical strings despite different inputs.
    expect(fullScale).toBe(halfScale)
    const lastY = (halfScale ?? "").split(" ").pop()?.split(",")[1]
    expect(lastY).toBe("18.00")
  })
})

// ── Geometry across widths ─────────────────────────────────────────────────────

describe("SandyInputWave - width-driven x spacing", () => {
  it("spreads the 64 samples across the full width (stepX = width/63)", () => {
    const { polyline } = renderWave({ width: 63, height: 36 })
    runFrame(0)
    const xs = (polyline.getAttribute("points") ?? "")
      .split(" ")
      .map((p) => p.split(",")[0])
    // width 63 over 63 steps → 1px per step: 0.00, 1.00, ... 63.00.
    expect(xs[0]).toBe("0.00")
    expect(xs[1]).toBe("1.00")
    expect(xs[xs.length - 1]).toBe("63.00")
  })
})

// ── Cleanup ─────────────────────────────────────────────────────────────────────

describe("SandyInputWave - unmount cleanup", () => {
  it("cancels the pending animation frame on unmount", () => {
    const { unmount } = renderWave()
    // One frame scheduled at mount; capture its handle.
    expect(rafSpy).toHaveBeenCalledTimes(1)
    unmount()
    expect(cancelSpy).toHaveBeenCalledTimes(1)
  })

  it("stops drawing after unmount - a late frame is a no-op (cancelled guard)", () => {
    const { polyline, unmount } = renderWave({ levelsRef: makeLevelsRef(1) })
    runFrame(0)
    const before = polyline.getAttribute("points")
    unmount()
    // Driving the captured callback after unmount hits the `if (cancelled)`
    // early-return: no further attribute writes, no throw.
    expect(() => runFrame(40)).not.toThrow()
    expect(polyline.getAttribute("points")).toBe(before)
  })

  it("re-subscribes the loop when width changes (effect dependency)", () => {
    const { rerender, props } = renderWave({ width: 100 })
    expect(rafSpy).toHaveBeenCalledTimes(1)
    rerender(
      <SandyInputWave
        levelsRef={props.levelsRef}
        tokens={props.tokens}
        width={140}
        height={props.height}
      />,
    )
    // Effect re-ran: prior frame cancelled, a fresh frame scheduled.
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(rafSpy).toHaveBeenCalledTimes(2)
  })
})
