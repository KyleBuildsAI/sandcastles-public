/**
 * Sandy client pure-logic - Behaviors 11 & 12 (framework-free seams).
 * Vitest, node environment. Tests the extracted decision functions
 * that drive the overlay's gestures, scroll-stick, narration gate,
 * and wave-reveal keying.
 */
import { describe, it, expect } from "vitest"
import {
  artifactSignature,
  classifyPress,
  isAtBottom,
  narrationGate,
} from "../../chat/voice/sandy-logic"

describe("artifactSignature (wave re-fire keying)", () => {
  it("returns empty for null visual", () => {
    expect(artifactSignature(null)).toBe("")
  })
  it("differs when format changes", () => {
    const a = artifactSignature({ format: "svg", content: "<svg/>" })
    const b = artifactSignature({ format: "html", content: "<svg/>" })
    expect(a).not.toBe(b)
  })
  it("differs when content changes", () => {
    const a = artifactSignature({ format: "svg", content: "<svg>1</svg>" })
    const b = artifactSignature({ format: "svg", content: "<svg>2</svg>" })
    expect(a).not.toBe(b)
  })
  it("is stable for the identical artifact (no spurious re-fire)", () => {
    const v = { format: "svg", content: "<svg>same</svg>" }
    expect(artifactSignature(v)).toBe(artifactSignature({ ...v }))
  })
})

describe("classifyPress (300ms tap-vs-hold)", () => {
  it("a quick press is a TAP", () => {
    expect(classifyPress(120)).toBe("tap")
  })
  it("a long press is a HOLD", () => {
    expect(classifyPress(450)).toBe("hold")
  })
  it("exactly at the threshold is a HOLD (>= boundary)", () => {
    expect(classifyPress(300)).toBe("hold")
  })
  it("just under the threshold is a TAP", () => {
    expect(classifyPress(299)).toBe("tap")
  })
})

describe("isAtBottom (scroll-stick)", () => {
  it("true when exactly at the bottom", () => {
    expect(isAtBottom(900, 1000, 100)).toBe(true)  // dist 0
  })
  it("true within the 80px sticky band", () => {
    expect(isAtBottom(830, 1000, 100)).toBe(true)  // dist 70
  })
  it("false when scrolled well up", () => {
    expect(isAtBottom(200, 1000, 100)).toBe(false) // dist 700
  })
  it("false just outside the band", () => {
    expect(isAtBottom(819, 1000, 100)).toBe(false) // dist 81
  })
})

describe("narrationGate (RMS + busy gate)", () => {
  it("speaks when mic quiet and not already speaking", () => {
    expect(narrationGate(0.01, false)).toBe("speak")
  })
  it("defers while the operator is speaking (mic hot)", () => {
    expect(narrationGate(0.2, false)).toBe("defer")
  })
  it("defers while a prior narration is still playing", () => {
    expect(narrationGate(0.0, true)).toBe("defer")
  })
  it("defers when both conditions hold", () => {
    expect(narrationGate(0.5, true)).toBe("defer")
  })
})
