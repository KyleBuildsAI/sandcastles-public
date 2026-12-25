/**
 * Coverage for the Sandy client pure-logic seams.
 *
 * sandy-logic.ts is a framework-free LOGIC module: four exported decision
 * functions, no React, no browser APIs, no imports. So this is a plain
 * import-and-call suite - no renderHook, no providers, no global stubs.
 *
 * The test lives in src/chat/voice/__tests__/, so the module is
 * "../sandy-logic". Vitest + jsdom (see vitest.config.ts), but nothing here
 * actually touches the DOM.
 *
 * Each function's every branch + boundary is exercised:
 *   - artifactSignature: null vs present, length + slice composition, the
 *     96-char truncation boundary, format passthrough.
 *   - classifyPress: below / at / above threshold with default + custom.
 *   - isAtBottom: inside / at / beyond threshold with default + custom; the
 *     scrollTop subtraction.
 *   - narrationGate: mic-hot defer, speaking defer, both-clear speak, and the
 *     RMS-threshold boundary with default + custom.
 */
import { describe, it, expect } from "vitest"
import {
  artifactSignature,
  classifyPress,
  isAtBottom,
  narrationGate,
  type SandyVisualLite,
} from "../sandy-logic"

// ── artifactSignature ─────────────────────────────────────────────────────────

describe("artifactSignature", () => {
  it("returns an empty string for null", () => {
    expect(artifactSignature(null)).toBe("")
  })

  it("composes format::length::slice for a short artifact (slice == whole content)", () => {
    const v: SandyVisualLite = { format: "html", content: "hello" }
    expect(artifactSignature(v)).toBe("html::5::hello")
  })

  it("handles empty content (length 0, empty slice)", () => {
    const v: SandyVisualLite = { format: "markdown", content: "" }
    expect(artifactSignature(v)).toBe("markdown::0::")
  })

  it("slices to the first 96 chars when content is longer", () => {
    const content = "x".repeat(200)
    const sig = artifactSignature({ format: "svg", content })
    // length reflects the FULL content, slice is only the first 96 chars.
    expect(sig).toBe(`svg::200::${"x".repeat(96)}`)
    expect(sig.endsWith("x".repeat(96))).toBe(true)
  })

  it("does not truncate content of exactly 96 chars", () => {
    const content = "y".repeat(96)
    const sig = artifactSignature({ format: "code", content })
    expect(sig).toBe(`code::96::${content}`)
  })

  it("includes only the first 96 chars at the 97-char boundary", () => {
    const content = "z".repeat(96) + "TAIL"
    const sig = artifactSignature({ format: "json", content })
    expect(sig).toBe(`json::100::${"z".repeat(96)}`)
    expect(sig).not.toContain("TAIL")
  })

  it("distinguishes two artifacts that differ only past the 96-char slice but share a length", () => {
    // Same format, same length, identical first 96 chars → identical signature
    // (this is the intended collision: the slice is a cheap proxy, not a hash).
    const head = "a".repeat(96)
    const a = artifactSignature({ format: "html", content: head + "ONE-extra" })
    const b = artifactSignature({ format: "html", content: head + "TWO-extra" })
    expect(a).toBe(b)
  })

  it("changes signature when the format changes", () => {
    const content = "same"
    expect(artifactSignature({ format: "html", content })).not.toBe(
      artifactSignature({ format: "markdown", content }),
    )
  })

  it("changes signature when only the length differs (same 96-char head)", () => {
    const head = "h".repeat(96)
    const shorter = artifactSignature({ format: "html", content: head })
    const longer = artifactSignature({ format: "html", content: head + "more" })
    expect(shorter).not.toBe(longer)
  })
})

// ── classifyPress ──────────────────────────────────────────────────────────────

describe("classifyPress", () => {
  it("classifies a short press as a tap (below default threshold)", () => {
    expect(classifyPress(100)).toBe("tap")
  })

  it("classifies a long press as a hold (above default threshold)", () => {
    expect(classifyPress(500)).toBe("hold")
  })

  it("treats exactly the default threshold (300) as a hold (>=)", () => {
    expect(classifyPress(300)).toBe("hold")
  })

  it("treats one ms below the default threshold as a tap", () => {
    expect(classifyPress(299)).toBe("tap")
  })

  it("treats a zero-duration press as a tap", () => {
    expect(classifyPress(0)).toBe("tap")
  })

  it("honors a custom threshold for the hold boundary", () => {
    expect(classifyPress(150, 150)).toBe("hold")
    expect(classifyPress(149, 150)).toBe("tap")
  })

  it("honors a custom threshold above the duration", () => {
    expect(classifyPress(500, 1000)).toBe("tap")
  })
})

// ── isAtBottom ─────────────────────────────────────────────────────────────────

describe("isAtBottom", () => {
  it("is true when pinned exactly at the bottom (distance 0)", () => {
    // scrollHeight 1000, clientHeight 400, scrollTop 600 → dist 0.
    expect(isAtBottom(600, 1000, 400)).toBe(true)
  })

  it("is true when within the default 80px threshold", () => {
    // dist = 1000 - 540 - 400 = 60 → within 80.
    expect(isAtBottom(540, 1000, 400)).toBe(true)
  })

  it("is true exactly at the default threshold boundary (dist == 80)", () => {
    // dist = 1000 - 520 - 400 = 80 → <= 80.
    expect(isAtBottom(520, 1000, 400)).toBe(true)
  })

  it("is false when one px beyond the default threshold (dist == 81)", () => {
    // dist = 1000 - 519 - 400 = 81 → > 80.
    expect(isAtBottom(519, 1000, 400)).toBe(false)
  })

  it("is false when scrolled far from the bottom", () => {
    // dist = 1000 - 0 - 400 = 600.
    expect(isAtBottom(0, 1000, 400)).toBe(false)
  })

  it("honors a custom threshold", () => {
    // dist = 1000 - 400 - 400 = 200.
    expect(isAtBottom(400, 1000, 400, 200)).toBe(true)
    expect(isAtBottom(400, 1000, 400, 199)).toBe(false)
  })

  it("handles content shorter than the viewport (negative distance → true)", () => {
    // dist = 200 - 0 - 400 = -200 → well within threshold.
    expect(isAtBottom(0, 200, 400)).toBe(true)
  })
})

// ── narrationGate ──────────────────────────────────────────────────────────────

describe("narrationGate", () => {
  it("defers while the mic is hot (RMS above the default threshold)", () => {
    expect(narrationGate(0.1, false)).toBe("defer")
  })

  it("defers while a prior utterance is still speaking (mic quiet)", () => {
    expect(narrationGate(0, true)).toBe("defer")
  })

  it("speaks when the mic is quiet and nothing is speaking", () => {
    expect(narrationGate(0, false)).toBe("speak")
  })

  it("prioritizes the mic-hot defer even when also speaking", () => {
    // Both conditions defer; the mic check is evaluated first.
    expect(narrationGate(0.5, true)).toBe("defer")
  })

  it("speaks exactly at the default RMS threshold (0.06 is not > 0.06)", () => {
    expect(narrationGate(0.06, false)).toBe("speak")
  })

  it("defers one increment above the default RMS threshold", () => {
    expect(narrationGate(0.061, false)).toBe("defer")
  })

  it("honors a custom RMS threshold for the mic-hot boundary", () => {
    expect(narrationGate(0.2, false, 0.3)).toBe("speak")
    expect(narrationGate(0.31, false, 0.3)).toBe("defer")
  })

  it("still defers for speech when a custom threshold leaves the mic below it", () => {
    expect(narrationGate(0.2, true, 0.3)).toBe("defer")
  })
})
