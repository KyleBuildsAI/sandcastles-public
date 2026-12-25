/**
 * Sandy client pure-logic seams (Piece Tests).
 *
 * These are the framework-free decision functions extracted from the
 * Sandy React components so they can be unit-tested with Vitest
 * WITHOUT a DOM or a rendered component tree. Each mirrors the inline
 * logic in its component; SandyOverlay imports `artifactSignature`
 * from here directly to drive the full-screen wave-reveal trigger. The
 * press / scroll / narration helpers are the
 * canonical versions of the decisions embedded in SandyOverlay's
 * pointer, scroll, and narration-queue handlers.
 */

export type SandyVisualLite = { format: string; content: string } | null

/**
 * Stable signature for "a NEW artifact arrived" vs "React re-rendered
 * the same artifact." Drives the wave-reveal remount key. Mirror of
 * the function in SandyArtifactPanel.tsx.
 */
export function artifactSignature(v: SandyVisualLite): string {
  if (!v) return ""
  return `${v.format}::${v.content.length}::${v.content.slice(0, 96)}`
}

/**
 * Tap-vs-hold press classifier. The overlay arms a 300 ms timer on
 * pointerdown; this is the equivalent pure decision given the press
 * duration. >= threshold = HOLD, else TAP.
 */
export function classifyPress(pressDurationMs: number, thresholdMs = 300): "tap" | "hold" {
  return pressDurationMs >= thresholdMs ? "hold" : "tap"
}

/**
 * Scroll-stick decision: is the viewport within `threshold` px of the
 * bottom? Drives whether new content auto-scrolls or shows the
 * "Jump to latest" pill. Mirror of SandyOverlay's onConvoScroll math.
 */
export function isAtBottom(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  thresholdPx = 80,
): boolean {
  const distFromBottom = scrollHeight - scrollTop - clientHeight
  return distFromBottom <= thresholdPx
}

/**
 * Narration side-channel gate: should we speak NOW, or defer? Defer
 * while the operator's mic is hot (RMS above threshold) OR while a
 * prior utterance is still being spoken. Mirror of SandyOverlay's
 * tickNarrationQueue gate.
 */
export function narrationGate(
  micRms: number,
  speechSynthesisSpeaking: boolean,
  rmsThreshold = 0.06,
): "speak" | "defer" {
  if (micRms > rmsThreshold) return "defer"
  if (speechSynthesisSpeaking) return "defer"
  return "speak"
}
