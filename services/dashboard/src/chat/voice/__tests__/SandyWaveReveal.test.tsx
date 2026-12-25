/**
 * Coverage for SandyWaveReveal - the full-screen ocean-wave reveal overlay.
 *
 * SandyWaveReveal is a tiny, self-contained presentational COMPONENT (default
 * export) with exactly one prop, `onDone`. On mount it schedules a single
 * `window.setTimeout(onDone, TOTAL_MS=2080)` and clears it on unmount. It picks
 * a stable, instance-local uid from `Math.random()` (lazy useState) used to
 * namespace the three <linearGradient> ids, then renders three stacked wave
 * layers (a / b / c). Layers `b` and `c` carry a foam <path>; layer `a` does
 * not. The foam path is the crest portion of the layer path, sliced at the
 * first " L1440,0" so the closing box edges are excluded.
 *
 * No react-router, react-query, or api/fetch - there are no providers and no
 * module mocks. The only "browser API" is window.setTimeout/clearTimeout, which
 * jsdom ships; we drive it deterministically with vi.useFakeTimers(). Math.random
 * is spied so the uid (and therefore the gradient ids) are predictable, and so a
 * remount can be shown to produce a distinct uid.
 *
 * The test lives in src/chat/voice/__tests__/, so the component is
 * "../SandyWaveReveal". Vitest + @testing-library/react in jsdom (see
 * vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, act } from "@testing-library/react"
import SandyWaveReveal from "../SandyWaveReveal"

const TOTAL_MS = 2080

// The three layer classes in render order, and which ones carry foam.
const LAYER_CLASSES = ["a", "b", "c"] as const
const FOAM_LAYERS = ["b", "c"] as const

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.runOnlyPendingTimers()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// ── onDone timer lifecycle ────────────────────────────────────────────────────

describe("SandyWaveReveal - onDone timer", () => {
  it("does not call onDone before TOTAL_MS elapses", () => {
    const onDone = vi.fn()
    render(<SandyWaveReveal onDone={onDone} />)

    // Just shy of the threshold → still not fired.
    act(() => {
      vi.advanceTimersByTime(TOTAL_MS - 1)
    })
    expect(onDone).not.toHaveBeenCalled()
  })

  it("calls onDone exactly once after TOTAL_MS elapses", () => {
    const onDone = vi.fn()
    render(<SandyWaveReveal onDone={onDone} />)

    act(() => {
      vi.advanceTimersByTime(TOTAL_MS)
    })
    expect(onDone).toHaveBeenCalledTimes(1)

    // No further firing after the single self-timed sweep.
    act(() => {
      vi.advanceTimersByTime(TOTAL_MS * 3)
    })
    expect(onDone).toHaveBeenCalledTimes(1)
  })

  it("clears the timeout on unmount so onDone never fires after teardown", () => {
    const onDone = vi.fn()
    const clearSpy = vi.spyOn(window, "clearTimeout")
    const { unmount } = render(<SandyWaveReveal onDone={onDone} />)

    unmount()
    expect(clearSpy).toHaveBeenCalled()

    act(() => {
      vi.advanceTimersByTime(TOTAL_MS * 2)
    })
    expect(onDone).not.toHaveBeenCalled()
  })

  it("re-arms the timeout with the latest onDone when the prop changes", () => {
    const first = vi.fn()
    const second = vi.fn()
    const { rerender } = render(<SandyWaveReveal onDone={first} />)

    // Swap the callback before the timer fires; the effect re-runs (onDone is a
    // dep) and the old timer is cleared, so only `second` is ever called.
    rerender(<SandyWaveReveal onDone={second} />)
    act(() => {
      vi.advanceTimersByTime(TOTAL_MS)
    })
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledTimes(1)
  })
})

// ── DOM structure: root + three layers ────────────────────────────────────────

describe("SandyWaveReveal - structure", () => {
  it("renders an aria-hidden root with overflow-clipping styles", () => {
    const { container } = render(<SandyWaveReveal onDone={vi.fn()} />)
    const root = container.querySelector(".sandy-fswave-root") as HTMLElement
    expect(root).not.toBeNull()
    expect(root).toHaveAttribute("aria-hidden", "true")

    // The inline <style> block is present (CSS keyframes for the sweep).
    const style = root.querySelector("style") as HTMLStyleElement
    expect(style).not.toBeNull()
    expect(style.textContent).toContain("@keyframes sandy-fswave-a")
    expect(style.textContent).toContain("prefers-reduced-motion")
  })

  it("renders exactly three layers in a/b/c order, each with its layer opacity", () => {
    const { container } = render(<SandyWaveReveal onDone={vi.fn()} />)
    const layers = container.querySelectorAll(".sandy-fswave-layer")
    expect(layers).toHaveLength(3)

    const expectedOpacity: Record<(typeof LAYER_CLASSES)[number], string> = {
      a: "0.42",
      b: "0.6",
      c: "0.82",
    }
    LAYER_CLASSES.forEach((cls) => {
      const layer = container.querySelector(`.sandy-fswave-${cls}`) as HTMLElement
      expect(layer).not.toBeNull()
      expect(layer).toHaveClass("sandy-fswave-layer")
      expect(layer.style.opacity).toBe(expectedOpacity[cls])
      // Each layer wraps a single <svg>.
      expect(layer.querySelectorAll("svg")).toHaveLength(1)
    })
  })

  it("gives every layer's svg a viewBox and non-uniform preserveAspectRatio", () => {
    const { container } = render(<SandyWaveReveal onDone={vi.fn()} />)
    const svgs = container.querySelectorAll(".sandy-fswave-layer > svg")
    expect(svgs).toHaveLength(3)
    svgs.forEach((svg) => {
      expect(svg.getAttribute("viewBox")).toBe("0 0 1440 1300")
      expect(svg.getAttribute("preserveAspectRatio")).toBe("none")
    })
  })
})

// ── gradient ids derived from the lazy uid ────────────────────────────────────

describe("SandyWaveReveal - gradient ids", () => {
  it("namespaces each gradient id by the uid and wires the fill to it", () => {
    // Force a deterministic uid: Math.random()->toString(36).slice(2,9).
    // 0.5 → "0.i0i0i0..." in base36, slice(2,9) = "i0i0i0i".
    vi.spyOn(Math, "random").mockReturnValue(0.5)
    const uid = (0.5).toString(36).slice(2, 9)

    const { container } = render(<SandyWaveReveal onDone={vi.fn()} />)

    LAYER_CLASSES.forEach((cls) => {
      const expectedId = `wave-${uid}-${cls}`
      const grad = container.querySelector(`#${expectedId}`)
      expect(grad).not.toBeNull()
      expect(grad?.tagName.toLowerCase()).toBe("lineargradient")

      // The fill <path> in the same layer references the gradient by url().
      const layer = container.querySelector(`.sandy-fswave-${cls}`) as HTMLElement
      const fillPath = layer.querySelector("path[fill]") as SVGPathElement
      expect(fillPath.getAttribute("fill")).toBe(`url(#${expectedId})`)
    })
  })

  it("each gradient carries three accent-tinted stops with per-layer opacities", () => {
    const { container } = render(<SandyWaveReveal onDone={vi.fn()} />)
    const grad = container.querySelector("#" + CSS.escape(firstGradientId(container)))!
    const stops = grad.querySelectorAll("stop")
    expect(stops).toHaveLength(3)
    stops.forEach((stop) => {
      expect(stop.getAttribute("stop-color")).toBe("var(--sandy-accent)")
    })
    // Layer "a": gradTop 0.12 at 0%, gradBot 0.3 at 78% and 100%.
    expect(stops[0].getAttribute("offset")).toBe("0%")
    expect(stops[0].getAttribute("stop-opacity")).toBe("0.12")
    expect(stops[1].getAttribute("offset")).toBe("78%")
    expect(stops[1].getAttribute("stop-opacity")).toBe("0.3")
    expect(stops[2].getAttribute("offset")).toBe("100%")
    expect(stops[2].getAttribute("stop-opacity")).toBe("0.3")
  })

  it("keeps the uid stable across re-renders but distinct across remounts", () => {
    // Distinct values per call so two mounts differ; stable within one mount.
    const seq = [0.111111, 0.999999, 0.42]
    let i = 0
    vi.spyOn(Math, "random").mockImplementation(() => seq[Math.min(i++, seq.length - 1)])

    const { container, rerender, unmount } = render(<SandyWaveReveal onDone={vi.fn()} />)
    const idA = firstGradientId(container)

    // Re-render the SAME instance → lazy useState is not re-initialized.
    rerender(<SandyWaveReveal onDone={vi.fn()} />)
    expect(firstGradientId(container)).toBe(idA)

    // Remount → a fresh useState init pulls the next Math.random() value.
    unmount()
    const { container: c2 } = render(<SandyWaveReveal onDone={vi.fn()} />)
    expect(firstGradientId(c2)).not.toBe(idA)
  })
})

/** The id of the first <linearGradient> (layer "a") in a rendered tree. */
function firstGradientId(container: HTMLElement): string {
  const grad = container.querySelector("linearGradient")
  if (!grad) throw new Error("no linearGradient was rendered")
  return grad.id
}

// ── foam crest path (front two layers only) ───────────────────────────────────

describe("SandyWaveReveal - foam crest", () => {
  it("draws a foam path on layers b and c but not on layer a", () => {
    const { container } = render(<SandyWaveReveal onDone={vi.fn()} />)

    // Layer "a": only the single fill path, no stroked foam path.
    const layerA = container.querySelector(".sandy-fswave-a") as HTMLElement
    expect(layerA.querySelectorAll("path")).toHaveLength(1)
    expect(layerA.querySelector("path[stroke]")).toBeNull()

    // Layers "b" and "c": a fill path plus a stroked foam path.
    FOAM_LAYERS.forEach((cls) => {
      const layer = container.querySelector(`.sandy-fswave-${cls}`) as HTMLElement
      expect(layer.querySelectorAll("path")).toHaveLength(2)
      const foam = layer.querySelector("path[stroke]") as SVGPathElement
      expect(foam).not.toBeNull()
      expect(foam.getAttribute("fill")).toBe("none")
      expect(foam.getAttribute("stroke-linecap")).toBe("round")
      expect(foam.getAttribute("vector-effect")).toBe("non-scaling-stroke")
    })
  })

  it("traces foam over the crest only (slices off the closing box edges)", () => {
    const { container } = render(<SandyWaveReveal onDone={vi.fn()} />)

    const layerB = container.querySelector(".sandy-fswave-b") as HTMLElement
    const fillPath = layerB.querySelector("path[fill='none']") === null
      ? (layerB.querySelector("path:not([stroke])") as SVGPathElement)
      : (layerB.querySelector("path[fill^='url']") as SVGPathElement)
    const foam = layerB.querySelector("path[stroke]") as SVGPathElement

    const fullPath = fillPath.getAttribute("d") as string
    const crestPath = foam.getAttribute("d") as string

    // The foam path is the prefix of the full path up to the first " L1440,0".
    expect(fullPath).toContain(" L1440,0")
    expect(crestPath).toBe(fullPath.split(" L1440,0")[0])
    expect(crestPath).not.toContain("L1440,0")
    // It still starts at the same move command.
    expect(crestPath.startsWith("M0,1000")).toBe(true)
  })

  it("applies the per-layer foam stroke styling (b vs c differ)", () => {
    const { container } = render(<SandyWaveReveal onDone={vi.fn()} />)

    const foamB = container.querySelector(".sandy-fswave-b path[stroke]") as SVGPathElement
    expect(foamB.getAttribute("stroke")).toBe("rgba(255,255,255,0.85)")
    expect(foamB.getAttribute("stroke-opacity")).toBe("0.35")
    expect(foamB.getAttribute("stroke-width")).toBe("3")

    const foamC = container.querySelector(".sandy-fswave-c path[stroke]") as SVGPathElement
    expect(foamC.getAttribute("stroke")).toBe(
      "color-mix(in srgb, var(--sandy-accent) 30%, #ffffff)",
    )
    expect(foamC.getAttribute("stroke-opacity")).toBe("0.8")
    expect(foamC.getAttribute("stroke-width")).toBe("5")
  })
})
