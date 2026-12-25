/**
 * Coverage for SandyArtifactStage - the blended, majority-screen presentation
 * of a Sandy visual artifact (the four non-"standardized" surfaces).
 *
 * SandyArtifactStage is a PURE PRESENTATIONAL COMPONENT (default export). It
 * takes a small props bag (visual / meta / intent / style / tokens / onDismiss)
 * and renders:
 *   - null when `visual` is null (the early gate),
 *   - a `role="region"` stage root carrying `data-style` + the inline
 *     --acc/--glow/--core CSS variables from `tokens`,
 *   - for markdown visuals: a `.sandy-stage-body` rendered through ReactMarkdown,
 *   - for html/svg visuals: a sandboxed `<iframe title="Sandy visual artifact">`
 *     whose srcDoc embeds the content (built by the internal buildSrcDoc),
 *   - for the "ambient-bleed" style: an extra blurred copy of the SAME artifact
 *     behind the frame - an aria-hidden iframe for html/svg, or an aria-hidden
 *     `.sandy-stage-bleed` div (content sliced to 600 chars) for markdown,
 *   - a dismiss `<button aria-label="Dismiss visual">` only when `onDismiss` is
 *     given (clicking fires it),
 *   - a `.sandy-stage-meta` footer only when `meta.model` is set, optionally
 *     suffixed with the latency (when `latencyMs` is a number) and the intent.
 *
 * No react-router, react-query, browser APIs, or api/fetch are touched - every
 * input is a prop, so no providers and no global stubs are needed. The one
 * external runtime dep is `react-markdown`; like the other dashboard suites
 * (see CanvasSidePanel.test.tsx) we replace it with a light stand-in that
 * renders its children verbatim so the markdown text is queryable.
 *
 * The test lives in src/chat/voice/__tests__/, so the component is
 * "../SandyArtifactStage". Vitest + @testing-library/react in jsdom (see
 * vitest.config.ts).
 */
import type { ReactNode } from "react"
import { describe, it, expect, vi, afterEach } from "vitest"
import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

// ── react-markdown: light stand-in ───────────────────────────────────────────
//
// The real ESM markdown stack renders into nested prose nodes; for assertions we
// only need the raw text to land in the DOM. Render children verbatim inside a
// testid'd wrapper (the same idiom CanvasSidePanel.test.tsx uses).
vi.mock("react-markdown", () => ({
  default: ({ children }: { children: ReactNode }) => (
    <div data-testid="markdown">{children}</div>
  ),
}))

import SandyArtifactStage, {
  VISUAL_PRESENTATIONS,
  type SandyVisualStyle,
} from "../SandyArtifactStage"
import type { SandyThemeTokens } from "../useSandyTheme"

// ── Props factory ─────────────────────────────────────────────────────────────

const TOKENS: SandyThemeTokens = {
  glow: "#f5b400",
  core: "#fde68a",
  ring: "#a16207",
  accent: "#fde68a",
}

type StageStyle = Exclude<SandyVisualStyle, "standardized">

function makeProps(
  over: Partial<React.ComponentProps<typeof SandyArtifactStage>> = {},
): React.ComponentProps<typeof SandyArtifactStage> {
  return {
    visual: { format: "html", content: "<p>hello world</p>" },
    meta: null,
    intent: null,
    style: "glass-overlay" as StageStyle,
    tokens: TOKENS,
    onDismiss: undefined,
    ...over,
  }
}

function renderStage(
  over: Partial<React.ComponentProps<typeof SandyArtifactStage>> = {},
) {
  const props = makeProps(over)
  const result = render(<SandyArtifactStage {...props} />)
  return { ...result, props }
}

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Null gate ──────────────────────────────────────────────────────────────────

describe("SandyArtifactStage - null gate", () => {
  it("renders nothing when visual is null", () => {
    const { container } = renderStage({ visual: null })
    expect(container).toBeEmptyDOMElement()
    expect(
      screen.queryByRole("region", { name: "Sandy visual presentation" }),
    ).not.toBeInTheDocument()
  })
})

// ── Stage root: role, label, data-style, CSS variables ─────────────────────────

describe("SandyArtifactStage - stage root", () => {
  it("exposes a labelled region carrying the data-style and theme CSS variables", () => {
    renderStage({ style: "glass-overlay" })
    const region = screen.getByRole("region", { name: "Sandy visual presentation" })
    expect(region).toHaveClass("sandy-stage")
    expect(region).toHaveAttribute("data-style", "glass-overlay")
    // Inline custom properties come straight from the tokens.
    expect(region.style.getPropertyValue("--acc")).toBe(TOKENS.accent)
    expect(region.style.getPropertyValue("--glow")).toBe(TOKENS.glow)
    expect(region.style.getPropertyValue("--core")).toBe(TOKENS.core)
  })

  it.each(
    VISUAL_PRESENTATIONS.filter((p) => p.id !== "standardized").map((p) => p.id),
  )("renders the %s style with the matching data-style attribute", (style) => {
    renderStage({ style: style as StageStyle })
    const region = screen.getByRole("region", { name: "Sandy visual presentation" })
    expect(region).toHaveAttribute("data-style", style)
  })
})

// ── HTML / SVG artifact → sandboxed iframe + srcDoc ────────────────────────────

describe("SandyArtifactStage - html / svg iframe", () => {
  it("renders a sandboxed iframe whose srcDoc embeds the html content", () => {
    renderStage({ visual: { format: "html", content: "<p>embedded marker</p>" } })
    const iframe = screen.getByTitle("Sandy visual artifact") as HTMLIFrameElement
    expect(iframe.tagName).toBe("IFRAME")
    expect(iframe).toHaveAttribute("sandbox", "")
    expect(iframe).toHaveAttribute("loading", "lazy")
    expect(iframe).toHaveAttribute("referrerpolicy", "no-referrer")
    // buildSrcDoc wraps the content in a transparent-bg shell.
    expect(iframe.getAttribute("srcdoc")).toContain("<p>embedded marker</p>")
    expect(iframe.getAttribute("srcdoc")).toContain("background:transparent")
    expect(iframe.getAttribute("srcdoc")).toContain("<!doctype html>")
    // Not the markdown branch.
    expect(screen.queryByTestId("markdown")).not.toBeInTheDocument()
  })

  it("builds the same shell for svg content", () => {
    renderStage({ visual: { format: "svg", content: "<svg id='vec'></svg>" } })
    const iframe = screen.getByTitle("Sandy visual artifact") as HTMLIFrameElement
    expect(iframe.getAttribute("srcdoc")).toContain("<svg id='vec'></svg>")
  })
})

// ── Markdown artifact → ReactMarkdown body ─────────────────────────────────────

describe("SandyArtifactStage - markdown body", () => {
  it("renders markdown content through ReactMarkdown and emits an empty srcDoc", () => {
    renderStage({ visual: { format: "markdown", content: "# A Heading" } })
    // No iframe in the markdown branch.
    expect(screen.queryByTitle("Sandy visual artifact")).not.toBeInTheDocument()
    const md = screen.getByTestId("markdown")
    expect(md).toHaveTextContent("# A Heading")
    expect(md.closest(".sandy-stage-body")).not.toBeNull()
  })
})

// ── Ambient-bleed backdrop (style-specific extra layer) ────────────────────────

describe("SandyArtifactStage - ambient-bleed backdrop", () => {
  it("renders an aria-hidden bleed iframe for an html artifact", () => {
    const { container } = renderStage({
      style: "ambient-bleed",
      visual: { format: "html", content: "<p>bleed me</p>" },
    })
    const bleed = container.querySelector(".sandy-stage-bleed") as HTMLIFrameElement
    expect(bleed).not.toBeNull()
    expect(bleed.tagName).toBe("IFRAME")
    expect(bleed).toHaveAttribute("aria-hidden", "true")
    expect(bleed).toHaveAttribute("tabindex", "-1")
    expect(bleed.getAttribute("srcdoc")).toContain("<p>bleed me</p>")
    // The crisp foreground iframe is also present.
    expect(screen.getByTitle("Sandy visual artifact")).toBeInTheDocument()
  })

  it("renders an aria-hidden bleed div (content sliced to 600 chars) for markdown", () => {
    const long = "x".repeat(900)
    const { container } = renderStage({
      style: "ambient-bleed",
      visual: { format: "markdown", content: long },
    })
    const bleed = container.querySelector(".sandy-stage-bleed") as HTMLElement
    expect(bleed).not.toBeNull()
    expect(bleed.tagName).toBe("DIV")
    expect(bleed).toHaveAttribute("aria-hidden", "true")
    // Only the first 600 chars bleed through.
    expect(bleed.textContent).toBe("x".repeat(600))
    // The crisp foreground still renders the full markdown body.
    expect(screen.getByTestId("markdown")).toHaveTextContent(long)
  })

  it("renders no bleed layer for a non-ambient style", () => {
    const { container } = renderStage({
      style: "vignette-immersion",
      visual: { format: "html", content: "<p>no bleed</p>" },
    })
    expect(container.querySelector(".sandy-stage-bleed")).toBeNull()
  })
})

// ── Dismiss button ──────────────────────────────────────────────────────────────

describe("SandyArtifactStage - dismiss", () => {
  it("omits the dismiss button when onDismiss is not provided", () => {
    renderStage({ onDismiss: undefined })
    expect(
      screen.queryByRole("button", { name: "Dismiss visual" }),
    ).not.toBeInTheDocument()
  })

  it("renders the dismiss button and fires onDismiss on click", async () => {
    const user = userEvent.setup()
    const onDismiss = vi.fn()
    renderStage({ onDismiss })
    const btn = screen.getByRole("button", { name: "Dismiss visual" })
    expect(btn).toHaveAttribute("title", "Dismiss")
    await user.click(btn)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })
})

// ── Meta footer (model · latency · intent) ─────────────────────────────────────

describe("SandyArtifactStage - meta footer", () => {
  it("omits the meta footer when meta is null", () => {
    const { container } = renderStage({ meta: null })
    expect(container.querySelector(".sandy-stage-meta")).toBeNull()
  })

  it("omits the meta footer when meta has no model", () => {
    const { container } = renderStage({ meta: { latencyMs: 1200 } })
    expect(container.querySelector(".sandy-stage-meta")).toBeNull()
  })

  it("shows just the model when latency and intent are absent", () => {
    const { container } = renderStage({ meta: { model: "gpt-test" }, intent: null })
    const footer = container.querySelector(".sandy-stage-meta") as HTMLElement
    expect(footer).not.toBeNull()
    expect(footer.textContent).toBe("gpt-test")
  })

  it("appends the latency in seconds (one decimal) when latencyMs is a number", () => {
    const { container } = renderStage({
      meta: { model: "gpt-test", latencyMs: 2340 },
      intent: null,
    })
    const footer = container.querySelector(".sandy-stage-meta") as HTMLElement
    // 2340ms → "2.3s"
    expect(footer.textContent).toBe("gpt-test · 2.3s")
  })

  it("appends the intent when one is provided", () => {
    const { container } = renderStage({
      meta: { model: "gpt-test" },
      intent: "summarize",
    })
    const footer = container.querySelector(".sandy-stage-meta") as HTMLElement
    expect(footer.textContent).toBe("gpt-test · summarize")
  })

  it("combines model, latency, and intent when all three are present", () => {
    const { container } = renderStage({
      meta: { model: "gpt-test", latencyMs: 500 },
      intent: "draft",
    })
    const footer = within(container).getByText("gpt-test · 0.5s · draft")
    expect(footer).toHaveClass("sandy-stage-meta")
  })
})

// ── VISUAL_PRESENTATIONS table ─────────────────────────────────────────────────

describe("SandyArtifactStage - VISUAL_PRESENTATIONS table", () => {
  it("exposes the five presentation entries with unique ids and labels", () => {
    expect(VISUAL_PRESENTATIONS).toHaveLength(5)
    const ids = VISUAL_PRESENTATIONS.map((p) => p.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toContain("standardized")
    expect(ids).toContain("ambient-bleed")
    for (const entry of VISUAL_PRESENTATIONS) {
      expect(entry.label).toBeTruthy()
      expect(entry.desc).toBeTruthy()
    }
  })
})
