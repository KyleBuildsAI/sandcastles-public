// Vitest global setup for the dashboard test suite.
// - jest-dom matchers (toBeInTheDocument, toHaveTextContent, ...)
// - jsdom polyfills the browser doesn't ship that React components touch.
import "@testing-library/jest-dom/vitest"
import { afterEach, vi } from "vitest"
import { cleanup } from "@testing-library/react"

// Unmount React trees between tests so the DOM doesn't accumulate.
afterEach(() => {
  cleanup()
})

// ── jsdom polyfills ─────────────────────────────────────────────────────────
if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
}

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
class IntersectionObserverStub {
  readonly root = null
  readonly rootMargin = ""
  readonly thresholds: ReadonlyArray<number> = []
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] { return [] }
}
globalThis.ResizeObserver = globalThis.ResizeObserver ?? (ResizeObserverStub as unknown as typeof ResizeObserver)
globalThis.IntersectionObserver = globalThis.IntersectionObserver ?? (IntersectionObserverStub as unknown as typeof IntersectionObserver)

if (!window.scrollTo) {
  window.scrollTo = (() => {}) as typeof window.scrollTo
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {}
}

// Default fetch stub so accidental real network calls fail fast & loud rather
// than hanging; individual tests override globalThis.fetch as needed.
if (!globalThis.fetch) {
  globalThis.fetch = vi.fn(async () => {
    throw new Error("fetch not mocked in this test")
  }) as unknown as typeof globalThis.fetch
}
