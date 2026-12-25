/**
 * Coverage for SaveBadge - the tiny pill rendered next to an artifact title
 * that reflects the autosave state owned by useArtifactAutosave.
 *
 * SaveBadge is a pure presentational COMPONENT (named export). It takes three
 * props - `status` (a SaveStatus union), `lastSavedAt` (Date | null), and
 * `errorMsg` (string | null) - and renders an icon + label + tooltip. There are
 * no browser-API surfaces, no react-router, no react-query, and no api/fetch:
 * every input is a prop, so no providers and no module mocks are needed. Its
 * only runtime dependency is lucide-react, which renders inline <svg> in jsdom.
 *
 * The `SaveStatus` import in the source is a type-only import, so importing the
 * component does NOT pull in useArtifactAutosave's apiFetch at runtime. We use
 * plain string literals (cast through a tiny helper) for the status prop to keep
 * the test free of the hook module entirely.
 *
 * Every branch of the switch is exercised:
 *   - "saving"  → Loader2 spinner + "Saving…"   + text-sc-muted
 *   - "saved"   → Check + "Saved <time>" (lastSavedAt present)  + emerald
 *   - "saved"   → Check + bare "Saved" (lastSavedAt null)       + emerald
 *   - "dirty"   → Cloud + "Unsaved changes"      + text-amber-400
 *   - "error"   → AlertTriangle + "Save failed: <msg>" + text-red-400
 *   - "error"   → "Save failed: unknown" (errorMsg null) fallback
 *   - default   → no icon + "Idle"            + text-sc-dim
 *   - the title attribute mirrors errorMsg ?? undefined for every status.
 *
 * The test lives in src/chat/canvas/__tests__/, so the component is
 * "../SaveBadge".
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, afterEach } from "vitest"
import { render, screen, within, cleanup } from "@testing-library/react"
import { SaveBadge } from "../SaveBadge"

// SaveStatus is a string union owned by useArtifactAutosave; we mirror the
// literal values here so the test never imports that (apiFetch-bearing) module.
type Status = "idle" | "saving" | "saved" | "dirty" | "error"

type BadgeProps = React.ComponentProps<typeof SaveBadge>

function renderBadge(over: Partial<BadgeProps> = {}) {
  const props: BadgeProps = {
    status: "idle" as Status,
    lastSavedAt: null,
    errorMsg: null,
    ...over,
  }
  return { ...render(<SaveBadge {...props} />), props }
}

/** The badge root is the only top-level <span> with the inline-flex class. */
function getBadge(): HTMLElement {
  const root = document.querySelector(
    "span.inline-flex.items-center",
  ) as HTMLElement | null
  if (!root) throw new Error("badge root span was not rendered")
  return root
}

afterEach(() => {
  cleanup()
})

// ── saving ─────────────────────────────────────────────────────────────────────

describe("SaveBadge - saving", () => {
  it("renders the spinning Loader2 icon, the 'Saving…' label and the muted class", () => {
    renderBadge({ status: "saving" })
    const badge = getBadge()

    expect(within(badge).getByText("Saving…")).toBeInTheDocument()
    // text-sc-muted is applied for the saving state.
    expect(badge.className).toContain("text-sc-muted")
    // Loader2 renders an svg carrying the animate-spin class.
    const spinner = badge.querySelector("svg.animate-spin")
    expect(spinner).not.toBeNull()
    // No tooltip when errorMsg is null.
    expect(badge).not.toHaveAttribute("title")
  })
})

// ── saved ──────────────────────────────────────────────────────────────────────

describe("SaveBadge - saved", () => {
  it("renders 'Saved <time>' with a Check icon when lastSavedAt is a Date", () => {
    const when = new Date("2026-05-29T14:05:00")
    renderBadge({ status: "saved", lastSavedAt: when })
    const badge = getBadge()

    const expectedTime = when.toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    })
    expect(within(badge).getByText(`Saved ${expectedTime}`)).toBeInTheDocument()
    expect(badge.className).toContain("text-emerald-400")
    // Some icon svg is present (Check), and it is NOT the spinner.
    expect(badge.querySelector("svg")).not.toBeNull()
    expect(badge.querySelector("svg.animate-spin")).toBeNull()
  })

  it("renders the bare 'Saved' label when lastSavedAt is null", () => {
    renderBadge({ status: "saved", lastSavedAt: null })
    const badge = getBadge()

    expect(within(badge).getByText("Saved")).toBeInTheDocument()
    expect(badge.className).toContain("text-emerald-400")
  })
})

// ── dirty ──────────────────────────────────────────────────────────────────────

describe("SaveBadge - dirty", () => {
  it("renders the Cloud icon, 'Unsaved changes' and the amber class", () => {
    renderBadge({ status: "dirty" })
    const badge = getBadge()

    expect(within(badge).getByText("Unsaved changes")).toBeInTheDocument()
    expect(badge.className).toContain("text-amber-400")
    expect(badge.querySelector("svg")).not.toBeNull()
  })
})

// ── error ──────────────────────────────────────────────────────────────────────

describe("SaveBadge - error", () => {
  it("renders 'Save failed: <errorMsg>' with the red class and a matching title", () => {
    renderBadge({ status: "error", errorMsg: "network down" })
    const badge = getBadge()

    expect(within(badge).getByText("Save failed: network down")).toBeInTheDocument()
    expect(badge.className).toContain("text-red-400")
    // AlertTriangle icon present.
    expect(badge.querySelector("svg")).not.toBeNull()
    // The tooltip mirrors errorMsg.
    expect(badge).toHaveAttribute("title", "network down")
  })

  it("falls back to 'Save failed: unknown' when errorMsg is null", () => {
    renderBadge({ status: "error", errorMsg: null })
    const badge = getBadge()

    expect(within(badge).getByText("Save failed: unknown")).toBeInTheDocument()
    expect(badge.className).toContain("text-red-400")
    // No title attribute when errorMsg is null (errorMsg ?? undefined).
    expect(badge).not.toHaveAttribute("title")
  })
})

// ── default / idle ───────────────────────────────────────────────────────────────

describe("SaveBadge - idle / default", () => {
  it("renders 'Idle' with no icon and the dim class for the idle status", () => {
    renderBadge({ status: "idle" })
    const badge = getBadge()

    expect(within(badge).getByText("Idle")).toBeInTheDocument()
    expect(badge.className).toContain("text-sc-dim")
    // The default branch sets icon = null → no svg is rendered.
    expect(badge.querySelector("svg")).toBeNull()
  })

  it("falls through to the default branch for an unrecognized status value", () => {
    // Force an out-of-union value to hit the switch default arm.
    renderBadge({ status: "bogus" as Status })
    const badge = getBadge()

    expect(within(badge).getByText("Idle")).toBeInTheDocument()
    expect(badge.className).toContain("text-sc-dim")
    expect(badge.querySelector("svg")).toBeNull()
  })
})

// ── tooltip wiring across statuses ───────────────────────────────────────────────

describe("SaveBadge - tooltip wiring", () => {
  it("applies the errorMsg as the title even for a non-error status", () => {
    // The title is `errorMsg ?? undefined`, independent of the status branch.
    renderBadge({ status: "dirty", errorMsg: "stale revision" })
    const badge = getBadge()

    expect(badge).toHaveAttribute("title", "stale revision")
    // Label still reflects the dirty branch, not the error text.
    expect(within(badge).getByText("Unsaved changes")).toBeInTheDocument()
  })

  it("renders the label inside a truncating span", () => {
    renderBadge({ status: "saving" })
    const badge = getBadge()
    const labelSpan = within(badge).getByText("Saving…")
    expect(labelSpan.className).toContain("truncate")
    expect(labelSpan.className).toContain("max-w-[14rem]")
  })
})
