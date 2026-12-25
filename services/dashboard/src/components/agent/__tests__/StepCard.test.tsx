/**
 * StepCard - coverage for the Debug-view single-step renderer.
 *
 * StepCard, StepLoadingPulse, and the two exported pure helpers
 * (parseStepThought, argSummary) form a dependency-light surface: the only
 * non-icon import is `formatDateTime` from "../../lib/datetime" (a thin
 * Intl.DateTimeFormat wrapper - left unmocked so the real "Clock <ts>" path is
 * exercised). lucide-react icons render as inline <svg>. There is no router,
 * no react-query, and no fetch/api seam, so these are plain render-and-assert
 * tests with Testing Library in jsdom (per vitest.config.ts). Extensionless
 * imports match the project idiom.
 *
 * Branches covered:
 *   parseStepThought -
 *     - null/empty raw → empty summary+thought
 *     - JSON envelope with a string `thought` (summary present / summary absent)
 *     - JSON-looking string that fails to parse → first-sentence fallback
 *     - JSON object whose `thought` is not a string → first-sentence fallback
 *     - plain prose → firstSentence split on "." / "\n" and 140-char clamp
 *   argSummary -
 *     - non-object / null action, action with no args, args not an object
 *     - string values quoted+sliced(40), non-string values JSON.stringify+slice(40)
 *     - only the first two arg entries are kept
 *   StepCard headlineSummary precedence -
 *     - think (decoded summary), act-with-tool, act default "action(...)",
 *       observe (140-clamp), replan fixed copy, and the no-headline case
 *   StepCard header -
 *     - phase icon present vs. the unknown-phase Zap fallback
 *     - status dot per status (completed/running/failed/pending/unknown)
 *     - failed → red phase text + "failed" badge
 *     - model chip: normal (zinc) vs. fallback (amber + "↻ " prefix + tooltip)
 *     - duration: shown for >0, hidden for 0 and for null
 *   StepCard deep mode sections -
 *     - created_at timestamp, Summary, Tool, Output preview, Error,
 *       Full think trace, Full action (JSON.stringify), Full observation (>280)
 *     - summary view hides the entire deep block
 *   StepLoadingPulse - static render
 */
import { describe, it, expect } from "vitest"
import { render, screen, within } from "@testing-library/react"
import {
  StepCard,
  StepLoadingPulse,
  parseStepThought,
  argSummary,
  type AgentStep,
  type StepViewMode,
} from "../StepCard"

// ── Fixture ───────────────────────────────────────────────────────────────

function makeStep(over: Partial<AgentStep> = {}): AgentStep {
  return {
    id: "s1",
    run_id: "run-1",
    step_number: 1,
    phase: "think",
    thought: null,
    action: null,
    observation: null,
    plan_diff: null,
    status: "completed",
    tokens_in: 100,
    tokens_out: 50,
    cost_usd: 0.01,
    duration_ms: null,
    error: null,
    created_at: "2026-05-01T20:42:00.000Z",
    ...over,
  }
}

function renderCard(step: AgentStep, viewMode: StepViewMode = "summary") {
  return render(<StepCard step={step} viewMode={viewMode} />)
}

// The status dot is the first leaf div inside the timeline gutter. Resolve it
// from the rendered tree so the status-class assertions stay implementation-
// stable across markup tweaks.
function statusDotEl(container: HTMLElement): HTMLElement {
  const dot = container.querySelector("div.rounded-full") as HTMLElement | null
  if (!dot) throw new Error("status dot not found")
  return dot
}

// ── parseStepThought ────────────────────────────────────────────────────────

describe("parseStepThought", () => {
  it("returns empty summary+thought for null", () => {
    expect(parseStepThought(null)).toEqual({ summary: "", thought: "" })
  })

  it("returns empty summary+thought for an empty string", () => {
    expect(parseStepThought("")).toEqual({ summary: "", thought: "" })
  })

  it("decodes a JSON envelope with both summary and thought", () => {
    const raw = JSON.stringify({ summary: "Plan the build", thought: "Step one, then two." })
    expect(parseStepThought(raw)).toEqual({
      summary: "Plan the build",
      thought: "Step one, then two.",
    })
  })

  it("decodes a JSON envelope whose summary is absent (summary → '')", () => {
    const raw = '{"summary": null, "thought": "deep reasoning here"}'
    // summary is present in the string (so the startsWith/.includes guard
    // passes) but is not a string, so it falls back to "".
    expect(parseStepThought(raw)).toEqual({ summary: "", thought: "deep reasoning here" })
  })

  it("falls back to first-sentence when the JSON-looking string fails to parse", () => {
    // Starts with "{" and includes "summary" but is not valid JSON.
    const raw = '{ "summary" oops not json. second clause'
    const out = parseStepThought(raw)
    expect(out.thought).toBe(raw)
    expect(out.summary).toBe('{ "summary" oops not json')
  })

  it("falls back to first-sentence when the parsed object's thought is not a string", () => {
    const raw = '{"summary": "s", "thought": 42}'
    const out = parseStepThought(raw)
    // thought is a number → the typeof guard fails → first-sentence fallback.
    expect(out.thought).toBe(raw)
    expect(out.summary).toBe(raw.split(/[.\n]/)[0].slice(0, 140))
  })

  it("splits plain prose on the first period", () => {
    expect(parseStepThought("First sentence. Second sentence.")).toEqual({
      summary: "First sentence",
      thought: "First sentence. Second sentence.",
    })
  })

  it("splits plain prose on the first newline", () => {
    expect(parseStepThought("line one\nline two")).toEqual({
      summary: "line one",
      thought: "line one\nline two",
    })
  })

  it("clamps the first-sentence summary to 140 characters", () => {
    const long = "x".repeat(300)
    const out = parseStepThought(long)
    expect(out.summary).toHaveLength(140)
    expect(out.thought).toBe(long)
  })
})

// ── argSummary ────────────────────────────────────────────────────────────

describe("argSummary", () => {
  it("returns '' for null / non-object actions", () => {
    expect(argSummary(null)).toBe("")
    expect(argSummary(undefined)).toBe("")
    expect(argSummary("a string")).toBe("")
    expect(argSummary(42)).toBe("")
  })

  it("returns '' when the action has no args", () => {
    expect(argSummary({ tool: "shell" })).toBe("")
  })

  it("returns '' when args is present but not an object", () => {
    expect(argSummary({ args: "nope" })).toBe("")
    expect(argSummary({ args: null })).toBe("")
  })

  it("quotes and slices string arg values to 40 chars", () => {
    expect(argSummary({ args: { path: "/etc/hosts" } })).toBe('path="/etc/hosts"')
    const longVal = "y".repeat(60)
    expect(argSummary({ args: { path: longVal } })).toBe(`path="${"y".repeat(40)}"`)
  })

  it("JSON-stringifies and slices non-string arg values to 40 chars", () => {
    expect(argSummary({ args: { count: 3, flag: true } })).toBe("count=3, flag=true")
  })

  it("keeps only the first two arg entries", () => {
    const out = argSummary({ args: { a: "1", b: "2", c: "3" } })
    expect(out).toBe('a="1", b="2"')
    expect(out).not.toContain("c=")
  })
})

// ── StepCard - headlineSummary precedence ───────────────────────────────────

describe("StepCard - headlineSummary", () => {
  it("uses the decoded summary for a think step", () => {
    const step = makeStep({
      phase: "think",
      thought: JSON.stringify({ summary: "Decide next move", thought: "long..." }),
    })
    renderCard(step)
    expect(screen.getByText("Decide next move")).toBeInTheDocument()
  })

  it("renders tool(args) for an act step with a tool name", () => {
    const step = makeStep({ phase: "act", action: { tool: "shell", args: { cmd: "ls" } } })
    renderCard(step)
    expect(screen.getByText('shell(cmd="ls")')).toBeInTheDocument()
  })

  it("falls back to 'action(...)' for an act step whose action has no tool", () => {
    const step = makeStep({ phase: "act", action: { args: { x: 1 } } })
    renderCard(step)
    expect(screen.getByText("action(x=1)")).toBeInTheDocument()
  })

  it("shows a 140-char observation slice for an observe step", () => {
    const obs = "z".repeat(200)
    const step = makeStep({ phase: "observe", observation: obs })
    renderCard(step)
    expect(screen.getByText("z".repeat(140))).toBeInTheDocument()
  })

  it("shows fixed copy for a replan step", () => {
    const step = makeStep({ phase: "replan" })
    renderCard(step)
    expect(screen.getByText("Planner re-generated the plan")).toBeInTheDocument()
  })

  it("renders no headline line when there is nothing to summarize", () => {
    // think phase but null thought → decoded.summary is "" → no other branch
    // matches → headlineSummary is "" (falsy) → the <p> is not rendered.
    const { container } = renderCard(makeStep({ phase: "think", thought: null }))
    expect(container.querySelector("p.line-clamp-1")).toBeNull()
  })

  it("renders no headline for an act step with a null action", () => {
    const { container } = renderCard(makeStep({ phase: "act", action: null }))
    expect(container.querySelector("p.line-clamp-1")).toBeNull()
  })
})

// ── StepCard - header (phase / status / model / duration) ───────────────────

describe("StepCard - header", () => {
  it("renders the capitalized phase label and step number", () => {
    renderCard(makeStep({ phase: "observe", step_number: 7 }))
    expect(screen.getByText("observe")).toBeInTheDocument()
    expect(screen.getByText("#7")).toBeInTheDocument()
  })

  it("renders an icon for a known phase", () => {
    const { container } = renderCard(makeStep({ phase: "act", action: { tool: "x" } }))
    // lucide icons render as inline <svg>; at least one is present in the header.
    expect(container.querySelector("svg")).toBeInTheDocument()
  })

  it("renders the Zap fallback icon for an unknown phase", () => {
    const { container } = renderCard(makeStep({ phase: "totally-unknown" }))
    expect(container.querySelector("svg")).toBeInTheDocument()
    expect(screen.getByText("totally-unknown")).toBeInTheDocument()
  })

  it.each([
    ["completed", "bg-green-500"],
    ["running", "bg-yellow-400"],
    ["failed", "bg-red-500"],
    ["pending", "bg-zinc-500"],
  ])("uses the %s status dot color", (status, klass) => {
    const { container } = renderCard(makeStep({ status }))
    expect(statusDotEl(container)).toHaveClass(klass)
  })

  it("uses the zinc fallback dot color for an unknown status", () => {
    const { container } = renderCard(makeStep({ status: "weird" }))
    expect(statusDotEl(container)).toHaveClass("bg-zinc-500")
  })

  it("renders the failed badge and red phase text for a failed step", () => {
    renderCard(makeStep({ phase: "act", status: "failed", action: { tool: "x" } }))
    // Two matches: the phase label (now red) and the standalone "failed" badge.
    const failedNodes = screen.getAllByText("failed")
    expect(failedNodes.length).toBeGreaterThanOrEqual(1)
    const phaseLabel = screen.getByText("act")
    expect(phaseLabel).toHaveClass("text-red-400")
  })

  it("does not render the failed badge for a non-failed step", () => {
    renderCard(makeStep({ status: "completed" }))
    expect(screen.queryByText("failed")).toBeNull()
  })

  it("renders a normal (zinc) model chip when no fallback was used", () => {
    renderCard(makeStep({ model: "claude-opus", fallback_used: false }))
    const chip = screen.getByText("claude-opus")
    expect(chip).toHaveClass("bg-zinc-800")
    expect(chip).toHaveAttribute("title", "Model that produced this step")
    expect(chip.textContent).not.toContain("↻")
  })

  it("renders an amber model chip with the ↻ prefix when a fallback was used", () => {
    renderCard(makeStep({ model: "gpt-4o", fallback_used: true }))
    const chip = screen.getByText(/gpt-4o/)
    expect(chip).toHaveClass("text-amber-300")
    expect(chip.textContent).toContain("↻")
    expect(chip).toHaveAttribute("title", "Fallback model used after primary failed")
  })

  it("renders no model chip when model is absent", () => {
    renderCard(makeStep({ model: null }))
    expect(screen.queryByTitle(/Model that produced this step|Fallback model used/)).toBeNull()
  })

  it("renders the duration in seconds when duration_ms > 0", () => {
    renderCard(makeStep({ duration_ms: 2500 }))
    expect(screen.getByText("2.5s")).toBeInTheDocument()
  })

  it("hides the duration when duration_ms is 0", () => {
    renderCard(makeStep({ duration_ms: 0 }))
    expect(screen.queryByText(/\ds$/)).toBeNull()
  })

  it("hides the duration when duration_ms is null", () => {
    renderCard(makeStep({ duration_ms: null }))
    expect(screen.queryByText(/\ds$/)).toBeNull()
  })
})

// ── StepCard - view modes ───────────────────────────────────────────────────

describe("StepCard - summary view mode", () => {
  it("does not render the deep card block", () => {
    const { container } = renderCard(
      makeStep({ phase: "observe", observation: "some output", error: "boom" }),
      "summary",
    )
    // The deep block is the bordered zinc-900 panel; absent in summary mode.
    expect(container.querySelector(".bg-zinc-900")).toBeNull()
    expect(screen.queryByText("Summary")).toBeNull()
    expect(screen.queryByText("Error")).toBeNull()
  })
})

describe("StepCard - deep view mode", () => {
  it("renders the created-at timestamp via formatDateTime", () => {
    const { container } = renderCard(makeStep({ created_at: "2026-05-01T20:42:00.000Z" }), "deep")
    // The deep panel exists.
    expect(container.querySelector(".bg-zinc-900")).toBeInTheDocument()
    // formatDateTime renders a full timestamp containing the year.
    expect(screen.getByText(/2026/)).toBeInTheDocument()
  })

  it("renders the Summary section when a headline exists", () => {
    const step = makeStep({
      phase: "think",
      thought: JSON.stringify({ summary: "A concise summary", thought: "the full trace" }),
    })
    renderCard(step, "deep")
    expect(screen.getByText("Summary")).toBeInTheDocument()
    // The summary text shows in both the headline <p> and the deep Summary block.
    expect(screen.getAllByText("A concise summary").length).toBeGreaterThanOrEqual(1)
  })

  it("renders the Tool section with tool(args) for an act step", () => {
    const step = makeStep({ phase: "act", action: { tool: "writeFile", args: { path: "/tmp/x" } } })
    renderCard(step, "deep")
    expect(screen.getByText("Tool")).toBeInTheDocument()
    // Tool block renders 'writeFile(path="/tmp/x")'.
    expect(screen.getAllByText('writeFile(path="/tmp/x")').length).toBeGreaterThanOrEqual(1)
  })

  it("does not render the Tool section for a non-act step", () => {
    renderCard(makeStep({ phase: "think", thought: "just thinking" }), "deep")
    expect(screen.queryByText("Tool")).toBeNull()
  })

  it("renders the Output preview section for an observe step", () => {
    const step = makeStep({ phase: "observe", observation: "short observation output" })
    renderCard(step, "deep")
    expect(screen.getByText("Output preview")).toBeInTheDocument()
    // 280-char preview slice; the short string appears verbatim.
    expect(screen.getAllByText("short observation output").length).toBeGreaterThanOrEqual(1)
  })

  it("renders the Error section for a failed step", () => {
    const step = makeStep({ phase: "act", status: "failed", error: "ENOENT: file missing" })
    renderCard(step, "deep")
    expect(screen.getByText("Error")).toBeInTheDocument()
    expect(screen.getByText("ENOENT: file missing")).toBeInTheDocument()
  })

  it("does not render the Error section when there is no error", () => {
    renderCard(makeStep({ error: null }), "deep")
    expect(screen.queryByText("Error")).toBeNull()
  })

  it("renders the Full think trace section when a decoded thought exists", () => {
    const step = makeStep({
      phase: "think",
      thought: JSON.stringify({ summary: "s", thought: "the full chain of reasoning" }),
    })
    renderCard(step, "deep")
    expect(screen.getByText("Full think trace")).toBeInTheDocument()
    expect(screen.getByText("the full chain of reasoning")).toBeInTheDocument()
  })

  it("does not render the Full think trace for a non-think step", () => {
    renderCard(makeStep({ phase: "act", action: { tool: "x" } }), "deep")
    expect(screen.queryByText("Full think trace")).toBeNull()
  })

  it("renders the Full action section with pretty-printed JSON when action is non-null", () => {
    const action = { tool: "shell", args: { cmd: "echo hi" } }
    const { container } = renderCard(makeStep({ phase: "act", action }), "deep")
    expect(screen.getByText("Full action")).toBeInTheDocument()
    const pre = container.querySelector("pre")
    expect(pre).not.toBeNull()
    expect(pre?.textContent).toBe(JSON.stringify(action, null, 2))
  })

  it("does not render the Full action section when action is null", () => {
    renderCard(makeStep({ phase: "think", thought: "thinking", action: null }), "deep")
    expect(screen.queryByText("Full action")).toBeNull()
  })

  it("renders the Full observation section when the observation exceeds 280 chars", () => {
    const longObs = "w".repeat(400)
    renderCard(makeStep({ phase: "observe", observation: longObs }), "deep")
    expect(screen.getByText("Full observation")).toBeInTheDocument()
    expect(screen.getByText(longObs)).toBeInTheDocument()
  })

  it("does not render the Full observation section for a short observation", () => {
    renderCard(makeStep({ phase: "observe", observation: "tiny" }), "deep")
    expect(screen.queryByText("Full observation")).toBeNull()
  })

  it("renders a comprehensive deep act card combining several sections", () => {
    const step = makeStep({
      phase: "act",
      status: "failed",
      action: { tool: "deploy", args: { env: "prod", region: "us-west" } },
      error: "deploy rejected",
      model: "claude-sonnet",
      fallback_used: true,
      duration_ms: 12340,
    })
    const { container } = renderCard(step, "deep")
    const panel = container.querySelector(".bg-zinc-900") as HTMLElement
    expect(panel).toBeInTheDocument()
    expect(within(panel).getByText("Summary")).toBeInTheDocument()
    expect(within(panel).getByText("Tool")).toBeInTheDocument()
    expect(within(panel).getByText("Error")).toBeInTheDocument()
    expect(within(panel).getByText("Full action")).toBeInTheDocument()
    // Header bits still render alongside the deep panel.
    expect(screen.getByText("12.3s")).toBeInTheDocument()
    expect(screen.getByText(/claude-sonnet/)).toHaveClass("text-amber-300")
  })
})

// ── StepLoadingPulse ────────────────────────────────────────────────────────

describe("StepLoadingPulse", () => {
  it("renders the 'Thinking...' pulse with a spinner", () => {
    const { container } = render(<StepLoadingPulse />)
    expect(screen.getByText("Thinking...")).toBeInTheDocument()
    // Spinner glyph + the pulsing dot both render as svg/div.
    expect(container.querySelector("svg")).toBeInTheDocument()
    expect(container.querySelector(".animate-pulse")).toBeInTheDocument()
  })
})
