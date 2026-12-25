/**
 * Coverage for SandyArtifactPanel - the panel that renders a self-contained
 * visual artifact Sandy returns on a `visual_assist` turn.
 *
 * SandyArtifactPanel is a pure presentational COMPONENT (default export). It
 * takes a `{ format, content }` visual (or null), an optional intent string, an
 * optional onDismiss callback, and optional meta `{ model, latencyMs }`. There
 * are no browser-API surfaces, no react-router, no react-query, and no
 * api/fetch - every input is a prop - so no providers and no module mocks are
 * needed. The component's only runtime dependency is react-markdown, which
 * renders fine inside jsdom.
 *
 * Branches covered:
 *   - null visual → renders nothing (early return + srcDoc "" memo branch),
 *   - format "markdown" → ReactMarkdown body, FileText icon, no iframe,
 *   - format "html" → sandboxed iframe with the html fragment in srcDoc,
 *   - format "svg" → sandboxed iframe with the svg in srcDoc,
 *   - intent present / absent,
 *   - meta.model present with latencyMs number / without latencyMs,
 *   - meta null and meta without a model → no model caption,
 *   - onDismiss present (button + click) / absent (no button).
 *
 * The test lives in src/chat/voice/__tests__/, so the component is
 * "../SandyArtifactPanel".
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, afterEach } from "vitest"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import SandyArtifactPanel, { type SandyVisualFormat } from "../SandyArtifactPanel"

// ── Props factory ─────────────────────────────────────────────────────────────

type PanelProps = React.ComponentProps<typeof SandyArtifactPanel>

function makeVisual(
  format: SandyVisualFormat,
  content: string,
): { format: SandyVisualFormat; content: string } {
  return { format, content }
}

function renderPanel(over: Partial<PanelProps> = {}) {
  const props: PanelProps = {
    visual: makeVisual("markdown", "# Hello"),
    ...over,
  }
  const result = render(<SandyArtifactPanel {...props} />)
  return { ...result, props }
}

/** Grab the artifact region (the panel root) for scoped queries. */
function getRegion() {
  return screen.getByRole("region", { name: "Sandy visual artifact" })
}

/** Grab the sandboxed iframe (only present for html/svg). */
function getIframe(): HTMLIFrameElement {
  const frame = document.querySelector(
    'iframe[title="Sandy visual artifact"]',
  ) as HTMLIFrameElement | null
  if (!frame) throw new Error("no iframe was rendered")
  return frame
}

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Null gate ─────────────────────────────────────────────────────────────────

describe("SandyArtifactPanel - null visual", () => {
  it("renders nothing when visual is null", () => {
    const { container } = renderPanel({ visual: null })
    expect(container).toBeEmptyDOMElement()
    expect(
      screen.queryByRole("region", { name: "Sandy visual artifact" }),
    ).not.toBeInTheDocument()
  })

  it("renders nothing even when intent/meta/onDismiss are supplied alongside a null visual", () => {
    const onDismiss = vi.fn()
    const { container } = renderPanel({
      visual: null,
      intent: "draw a chart",
      meta: { model: "gpt-5", latencyMs: 1200 },
      onDismiss,
    })
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByRole("button", { name: "Dismiss visual" })).not.toBeInTheDocument()
  })
})

// ── Markdown format ───────────────────────────────────────────────────────────

describe("SandyArtifactPanel - markdown format", () => {
  it("renders the markdown body via ReactMarkdown and labels the format", () => {
    renderPanel({ visual: makeVisual("markdown", "# Heading One\n\nbody text") })
    const region = getRegion()

    // Header format label.
    expect(within(region).getByText("markdown")).toBeInTheDocument()
    // ReactMarkdown turned the markdown into real DOM, not escaped text.
    expect(within(region).getByRole("heading", { name: "Heading One" })).toBeInTheDocument()
    expect(within(region).getByText("body text")).toBeInTheDocument()
    // No iframe in the markdown branch.
    expect(document.querySelector('iframe[title="Sandy visual artifact"]')).toBeNull()
  })

  it("escapes raw HTML inside markdown (no rehype-raw) rather than executing it", () => {
    renderPanel({ visual: makeVisual("markdown", "before <b>bold</b> after") })
    const region = getRegion()
    // Without rehype-raw the <b> stays as literal text, so no <b> element exists.
    expect(within(region).queryByText("bold", { selector: "b" })).not.toBeInTheDocument()
    // The literal angle-bracket markup survives as text content.
    expect(region.textContent).toContain("<b>bold</b>")
  })
})

// ── HTML format (sandboxed iframe) ─────────────────────────────────────────────

describe("SandyArtifactPanel - html format", () => {
  it("renders a fully sandboxed iframe and wraps the fragment in a doctype shell", () => {
    renderPanel({ visual: makeVisual("html", "<p>hi there</p>") })
    const region = getRegion()

    expect(within(region).getByText("html")).toBeInTheDocument()
    const frame = getIframe()
    // Empty sandbox attribute => maximum restriction (no scripts/same-origin).
    expect(frame).toHaveAttribute("sandbox", "")
    expect(frame).toHaveAttribute("referrerPolicy", "no-referrer")
    expect(frame).toHaveAttribute("loading", "lazy")

    const srcDoc = frame.getAttribute("srcdoc") ?? ""
    expect(srcDoc).toContain("<!doctype html>")
    expect(srcDoc).toContain("<p>hi there</p>")
    // The base style shell is injected.
    expect(srcDoc).toContain("color-scheme: dark")
    // No ReactMarkdown body in the html branch.
    expect(within(region).queryByRole("heading")).not.toBeInTheDocument()
  })

  it("embeds even script-bearing model HTML verbatim inside the opaque sandbox", () => {
    renderPanel({
      visual: makeVisual("html", "<script>fetch('/admin/secret')</script><div>x</div>"),
    })
    const srcDoc = getIframe().getAttribute("srcdoc") ?? ""
    // The string is embedded as-is; the empty sandbox is what neutralizes it.
    expect(srcDoc).toContain("<script>fetch('/admin/secret')</script>")
    expect(srcDoc).toContain("<div>x</div>")
  })
})

// ── SVG format (sandboxed iframe) ──────────────────────────────────────────────

describe("SandyArtifactPanel - svg format", () => {
  it("wraps svg content in the same sandboxed iframe shell", () => {
    renderPanel({
      visual: makeVisual("svg", '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>'),
    })
    const region = getRegion()

    expect(within(region).getByText("svg")).toBeInTheDocument()
    const frame = getIframe()
    expect(frame).toHaveAttribute("sandbox", "")
    const srcDoc = frame.getAttribute("srcdoc") ?? ""
    expect(srcDoc).toContain("<!doctype html>")
    expect(srcDoc).toContain('<svg viewBox="0 0 10 10">')
    expect(srcDoc).toContain("<circle")
    expect(srcDoc).toContain('<meta charset="utf-8">')
  })
})

// ── Intent caption ─────────────────────────────────────────────────────────────

describe("SandyArtifactPanel - intent caption", () => {
  it("shows the intent prefixed with a separator when provided", () => {
    renderPanel({ visual: makeVisual("markdown", "body"), intent: "render a table" })
    expect(screen.getByText("· render a table")).toBeInTheDocument()
  })

  it("omits the intent caption when intent is absent", () => {
    renderPanel({ visual: makeVisual("markdown", "body") })
    expect(screen.queryByText(/render a table/)).not.toBeInTheDocument()
  })

  it("omits the intent caption when intent is an empty string", () => {
    renderPanel({ visual: makeVisual("markdown", "body"), intent: "" })
    // Empty string is falsy → the intent <span> is not rendered.
    const region = getRegion()
    // Only the format label "markdown" is present; no dangling separator span.
    expect(within(region).queryByText(/^· /)).not.toBeInTheDocument()
  })
})

// ── Meta caption (model + latency) ─────────────────────────────────────────────

describe("SandyArtifactPanel - meta caption", () => {
  it("shows the model and formatted latency when both are present", () => {
    renderPanel({
      visual: makeVisual("markdown", "body"),
      meta: { model: "gpt-5-vision", latencyMs: 2340 },
    })
    // 2340ms → "2.3s".
    expect(screen.getByText("· gpt-5-vision · 2.3s")).toBeInTheDocument()
  })

  it("shows the model without latency when latencyMs is not a number", () => {
    renderPanel({
      visual: makeVisual("markdown", "body"),
      meta: { model: "claude-vision" },
    })
    expect(screen.getByText("· claude-vision")).toBeInTheDocument()
    // No latency suffix appended.
    expect(screen.queryByText(/· claude-vision · /)).not.toBeInTheDocument()
  })

  it("rounds latency to one decimal place", () => {
    renderPanel({
      visual: makeVisual("markdown", "body"),
      meta: { model: "m", latencyMs: 999 },
    })
    // 999 / 1000 → 0.999 → toFixed(1) → "1.0s".
    expect(screen.getByText("· m · 1.0s")).toBeInTheDocument()
  })

  it("omits the model caption when meta is null", () => {
    renderPanel({ visual: makeVisual("markdown", "body"), meta: null })
    const region = getRegion()
    expect(within(region).queryByText(/· /)).not.toBeInTheDocument()
  })

  it("omits the model caption when meta has no model field", () => {
    renderPanel({ visual: makeVisual("markdown", "body"), meta: { latencyMs: 500 } })
    const region = getRegion()
    // latencyMs alone (no model) → the whole caption span is skipped.
    expect(within(region).queryByText(/0\.5s/)).not.toBeInTheDocument()
  })
})

// ── Dismiss button ─────────────────────────────────────────────────────────────

describe("SandyArtifactPanel - dismiss affordance", () => {
  it("renders the dismiss button and fires onDismiss on click", async () => {
    const user = userEvent.setup()
    const onDismiss = vi.fn()
    renderPanel({ visual: makeVisual("markdown", "body"), onDismiss })

    const button = screen.getByRole("button", { name: "Dismiss visual" })
    expect(button).toHaveAttribute("title", "Dismiss")
    await user.click(button)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })

  it("renders no dismiss button when onDismiss is absent", () => {
    renderPanel({ visual: makeVisual("html", "<p>x</p>") })
    expect(screen.queryByRole("button", { name: "Dismiss visual" })).not.toBeInTheDocument()
  })
})

// ── Format icons + region wrapper ──────────────────────────────────────────────

describe("SandyArtifactPanel - wrapper + icons", () => {
  it("exposes the region landmark with the artifact label and keyframe style", () => {
    const { container } = renderPanel({ visual: makeVisual("markdown", "body") })
    const region = getRegion()
    expect(region).toBeInTheDocument()
    // The inline <style> with the fade-in keyframes is mounted.
    expect(container.querySelector("style")?.textContent).toContain(
      "sandy-artifact-fade-in",
    )
  })

  it("renders each format's distinct header label across all three formats", () => {
    // markdown
    const { unmount: u1 } = renderPanel({ visual: makeVisual("markdown", "x") })
    expect(within(getRegion()).getByText("markdown")).toBeInTheDocument()
    u1()

    // html
    const { unmount: u2 } = renderPanel({ visual: makeVisual("html", "<p>x</p>") })
    expect(within(getRegion()).getByText("html")).toBeInTheDocument()
    u2()

    // svg
    renderPanel({ visual: makeVisual("svg", "<svg></svg>") })
    expect(within(getRegion()).getByText("svg")).toBeInTheDocument()
  })
})
