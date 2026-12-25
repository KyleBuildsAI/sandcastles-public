/**
 * ActiveModelChip - coverage for the "which model is thinking" chip.
 *
 * ActiveModelChip is a dependency-free presentational component (its only
 * import is icon glyphs from lucide-react, which render as inline <svg>). It
 * has no router, no react-query, and no fetch/api seam, so these are plain
 * render-and-assert tests with Testing Library in jsdom (per vitest.config.ts).
 *
 * Branches covered:
 *   - empty state: neither activeModel nor requestedModel → "Model unknown"
 *   - displayModel precedence: activeModel wins, else requestedModel
 *   - compact layout: no-fallback (zinc) vs. fallback (amber) styling, the
 *     provider suffix "· Label" rendered only when a registry match exists,
 *     and the "Fallback" micro-label
 *   - full layout: local provider (HardDrive icon + emerald "Local" badge) vs.
 *     API provider (Cloud icon + blue "API" badge)
 *   - provider label resolution: a known key maps via PROVIDER_LABEL, an
 *     unknown-but-present provider passes through verbatim, a model with no
 *     registry match shows "Provider unknown"
 *   - fellBack derivation: explicit anyFallbackUsed, and the implicit
 *     requested≠active mismatch - including the two distinct tooltip strings
 *   - "N models used" badge when modelsUsed.length > 1
 *   - the "· primary: <requested>" subline (mismatch present AND not multiple)
 *   - re-render swaps content
 */
import { describe, it, expect } from "vitest"
import { render, screen, within } from "@testing-library/react"
import { ActiveModelChip } from "../ActiveModelChip"

// ── Empty state ──────────────────────────────────────────────────────────────

describe("ActiveModelChip - empty state", () => {
  it("renders 'Model unknown' when neither active nor requested model is set", () => {
    render(<ActiveModelChip />)
    const chip = screen.getByText(/Model unknown/i)
    expect(chip).toBeInTheDocument()
    expect(chip.tagName).toBe("SPAN")
    expect(chip).toHaveClass("text-zinc-500")
  })

  it("renders the empty state when both models are explicitly null/undefined", () => {
    render(<ActiveModelChip requestedModel={null} activeModel={null} />)
    expect(screen.getByText(/Model unknown/i)).toBeInTheDocument()
  })

  it("does not render a model name in the empty state", () => {
    render(<ActiveModelChip modelsUsed={[]} anyFallbackUsed={false} />)
    expect(screen.getByText(/Model unknown/i)).toBeInTheDocument()
    expect(screen.queryByText(/Local|API/)).toBeNull()
  })
})

// ── displayModel precedence ──────────────────────────────────────────────────

describe("ActiveModelChip - displayModel precedence", () => {
  it("prefers activeModel over requestedModel", () => {
    render(<ActiveModelChip requestedModel="gpt-4o" activeModel="claude-opus" />)
    expect(screen.getByText("claude-opus")).toBeInTheDocument()
    // The requested model is only shown via the "primary:" subline, which
    // requires a mismatch - present here, so it is shown.
    expect(screen.getByText(/primary: gpt-4o/)).toBeInTheDocument()
  })

  it("falls back to requestedModel when activeModel is absent", () => {
    render(<ActiveModelChip requestedModel="gemini-pro" />)
    expect(screen.getByText("gemini-pro")).toBeInTheDocument()
  })
})

// ── Compact layout ───────────────────────────────────────────────────────────

describe("ActiveModelChip - compact layout", () => {
  it("renders the compact pill with zinc styling and no fallback label", () => {
    const { container } = render(
      <ActiveModelChip activeModel="claude-sonnet" compact />,
    )
    const name = screen.getByText("claude-sonnet")
    expect(name).toBeInTheDocument()
    // Outer pill is zinc (not amber) absent any fallback signal.
    const pill = container.querySelector("span")!
    expect(pill).toHaveClass("bg-zinc-800/60")
    expect(pill).not.toHaveClass("bg-amber-500/10")
    // No "Fallback" micro-label.
    expect(screen.queryByText("Fallback")).toBeNull()
  })

  it("renders the provider suffix '· Label' only when the registry resolves it", () => {
    render(
      <ActiveModelChip
        activeModel="claude-sonnet"
        compact
        models={[{ name: "claude-sonnet", provider: "anthropic" }]}
      />,
    )
    // PROVIDER_LABEL["anthropic"] === "Anthropic"
    expect(screen.getByText(/· Anthropic/)).toBeInTheDocument()
  })

  it("omits the provider suffix when there is no registry match", () => {
    render(<ActiveModelChip activeModel="mystery-model" compact models={[]} />)
    expect(screen.getByText("mystery-model")).toBeInTheDocument()
    expect(screen.queryByText(/·/)).toBeNull()
  })

  it("applies amber styling and shows the 'Fallback' label when a fallback was used", () => {
    const { container } = render(
      <ActiveModelChip activeModel="claude-haiku" compact anyFallbackUsed />,
    )
    const pill = container.querySelector("span")!
    expect(pill).toHaveClass("bg-amber-500/10")
    expect(pill).not.toHaveClass("bg-zinc-800/60")
    expect(screen.getByText("Fallback")).toBeInTheDocument()
  })

  it("derives fallback from a requested≠active mismatch in compact mode", () => {
    render(
      <ActiveModelChip requestedModel="gpt-4o" activeModel="claude-opus" compact />,
    )
    expect(screen.getByText("Fallback")).toBeInTheDocument()
  })

  it("does not render the full-layout Local/API badge in compact mode", () => {
    render(
      <ActiveModelChip
        activeModel="claude-sonnet"
        compact
        models={[{ name: "claude-sonnet", provider: "anthropic" }]}
      />,
    )
    expect(screen.queryByText("API")).toBeNull()
    expect(screen.queryByText("Local")).toBeNull()
  })
})

// ── Full layout - provider class & badges ────────────────────────────────────

describe("ActiveModelChip - full layout (API provider)", () => {
  it("renders the model name, an 'API' badge, and the Cloud icon for a remote provider", () => {
    const { container } = render(
      <ActiveModelChip
        activeModel="gpt-4o"
        models={[{ name: "gpt-4o", provider: "openai" }]}
      />,
    )
    expect(screen.getByText("gpt-4o")).toBeInTheDocument()
    expect(screen.getByText("API")).toBeInTheDocument()
    expect(screen.queryByText("Local")).toBeNull()
    // Cloud icon (svg) is present; the emerald local-icon wrapper class is not.
    expect(container.querySelector("svg")).not.toBeNull()
    expect(container.querySelector(".ring-blue-500\\/30")).not.toBeNull()
    expect(container.querySelector(".ring-emerald-500\\/30")).toBeNull()
  })

  it("maps a known provider key via PROVIDER_LABEL in the subline", () => {
    render(
      <ActiveModelChip
        activeModel="gpt-4o"
        models={[{ name: "gpt-4o", provider: "openai" }]}
      />,
    )
    expect(screen.getByText("OpenAI")).toBeInTheDocument()
  })

  it("passes an unknown provider through verbatim (no PROVIDER_LABEL entry)", () => {
    render(
      <ActiveModelChip
        activeModel="some-model"
        models={[{ name: "some-model", provider: "acme" }]}
      />,
    )
    // providerKey "acme" is not in PROVIDER_LABEL → falls back to meta.provider.
    expect(screen.getByText("acme")).toBeInTheDocument()
  })

  it("shows 'Provider unknown' when the model has no registry match", () => {
    render(<ActiveModelChip activeModel="floating-model" />)
    expect(screen.getByText("Provider unknown")).toBeInTheDocument()
    // With no provider it is treated as non-local → API badge.
    expect(screen.getByText("API")).toBeInTheDocument()
  })
})

describe("ActiveModelChip - full layout (local provider)", () => {
  it("renders a 'Local' badge and the emerald icon wrapper for lm_studio", () => {
    const { container } = render(
      <ActiveModelChip
        activeModel="qwen-local"
        models={[{ name: "qwen-local", provider: "lm_studio" }]}
      />,
    )
    expect(screen.getByText("Local")).toBeInTheDocument()
    expect(screen.queryByText("API")).toBeNull()
    // PROVIDER_LABEL["lm_studio"] === "Local LLM"
    expect(screen.getByText("Local LLM")).toBeInTheDocument()
    expect(container.querySelector(".ring-emerald-500\\/30")).not.toBeNull()
    expect(container.querySelector(".ring-blue-500\\/30")).toBeNull()
  })

  it("treats provider 'ollama' as local (case-insensitive key)", () => {
    render(
      <ActiveModelChip
        activeModel="llama3"
        models={[{ name: "llama3", provider: "Ollama" }]}
      />,
    )
    expect(screen.getByText("Local")).toBeInTheDocument()
  })

  it("treats provider 'local' as local", () => {
    render(
      <ActiveModelChip
        activeModel="my-local"
        models={[{ name: "my-local", provider: "local" }]}
      />,
    )
    expect(screen.getByText("Local")).toBeInTheDocument()
  })
})

// ── Full layout - fallback pill & tooltips ───────────────────────────────────

describe("ActiveModelChip - fallback pill (full layout)", () => {
  it("shows the Fallback pill with the generic tooltip when only anyFallbackUsed is set", () => {
    render(<ActiveModelChip activeModel="claude-opus" anyFallbackUsed />)
    const pill = screen.getByText("Fallback").closest("span")!
    expect(pill).toHaveAttribute(
      "title",
      "Fallback model used after primary failed.",
    )
  })

  it("shows the Fallback pill with the requested→active tooltip on a model mismatch", () => {
    render(
      <ActiveModelChip requestedModel="gpt-4o" activeModel="claude-opus" />,
    )
    const pill = screen.getByText("Fallback").closest("span")!
    expect(pill).toHaveAttribute(
      "title",
      "Originally requested: gpt-4o. Routed to fallback after primary failed.",
    )
  })

  it("does not render a Fallback pill when requested equals active and no flag is set", () => {
    render(
      <ActiveModelChip requestedModel="claude-opus" activeModel="claude-opus" />,
    )
    expect(screen.queryByText("Fallback")).toBeNull()
  })
})

// ── Full layout - multiple-models / primary subline ──────────────────────────

describe("ActiveModelChip - subline variants", () => {
  it("shows the 'N models used' badge when more than one model was used", () => {
    render(
      <ActiveModelChip
        activeModel="claude-opus"
        modelsUsed={["claude-opus", "gpt-4o", "gemini-pro"]}
      />,
    )
    expect(screen.getByText(/3 models used/)).toBeInTheDocument()
  })

  it("does not show the models-used badge for a single-element modelsUsed", () => {
    render(
      <ActiveModelChip activeModel="claude-opus" modelsUsed={["claude-opus"]} />,
    )
    expect(screen.queryByText(/models used/)).toBeNull()
  })

  it("shows the '· primary: <requested>' subline on a mismatch when not multiple", () => {
    render(
      <ActiveModelChip requestedModel="gpt-4o" activeModel="claude-opus" />,
    )
    expect(screen.getByText(/primary: gpt-4o/)).toBeInTheDocument()
  })

  it("suppresses the 'primary:' subline when multiple models were used (badge wins)", () => {
    render(
      <ActiveModelChip
        requestedModel="gpt-4o"
        activeModel="claude-opus"
        modelsUsed={["gpt-4o", "claude-opus"]}
      />,
    )
    // The "2 models used" badge takes the subline slot; no "primary:" line.
    expect(screen.getByText(/2 models used/)).toBeInTheDocument()
    expect(screen.queryByText(/primary:/)).toBeNull()
  })

  it("renders no fallback pill and no primary subline for a clean single-model run", () => {
    const { container } = render(
      <ActiveModelChip
        activeModel="claude-opus"
        models={[{ name: "claude-opus", provider: "anthropic" }]}
      />,
    )
    expect(screen.queryByText("Fallback")).toBeNull()
    expect(screen.queryByText(/primary:/)).toBeNull()
    expect(screen.queryByText(/models used/)).toBeNull()
    // Provider subline still resolved from the registry.
    const root = container.firstElementChild as HTMLElement
    expect(within(root).getByText("Anthropic")).toBeInTheDocument()
  })
})

// ── Re-render ────────────────────────────────────────────────────────────────

describe("ActiveModelChip - re-render", () => {
  it("swaps from a populated chip to the empty state when models clear", () => {
    const { rerender } = render(<ActiveModelChip activeModel="claude-opus" />)
    expect(screen.getByText("claude-opus")).toBeInTheDocument()

    rerender(<ActiveModelChip activeModel={null} requestedModel={null} />)
    expect(screen.queryByText("claude-opus")).toBeNull()
    expect(screen.getByText(/Model unknown/i)).toBeInTheDocument()
  })

  it("swaps from compact to full layout when the compact prop flips off", () => {
    const { rerender } = render(
      <ActiveModelChip
        activeModel="gpt-4o"
        compact
        models={[{ name: "gpt-4o", provider: "openai" }]}
      />,
    )
    // Compact: no API/Local badge.
    expect(screen.queryByText("API")).toBeNull()

    rerender(
      <ActiveModelChip
        activeModel="gpt-4o"
        models={[{ name: "gpt-4o", provider: "openai" }]}
      />,
    )
    // Full: API badge now present.
    expect(screen.getByText("API")).toBeInTheDocument()
  })
})
