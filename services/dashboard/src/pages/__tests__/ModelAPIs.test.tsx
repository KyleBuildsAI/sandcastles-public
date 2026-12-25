/**
 * ModelAPIs - provider/capability catalog page coverage.
 *
 * Unlike the other dashboard pages, ModelAPIs is a *self-contained* presentational
 * route component: NO react-router, NO react-query, NO api/fetch, NO custom hooks,
 * NO WebSocket. Its entire data set is a hard-coded `providers` array baked into
 * the module. The only external collaborators are:
 *   - lucide-react icons (real, harmless SVGs - left unmocked).
 *   - navigator.clipboard.writeText (CopyButton) - jsdom does not ship this, so we
 *     install a stub per-test and assert it receives the snippet text.
 *
 * Because there are no providers to wrap, renderPage() simply renders the page;
 * the helper is kept for idiom parity with Home/Tasks. Extensionless import of
 * "../ModelAPIs" matches the project convention (test lives in src/pages/__tests__/).
 *
 * Branch / interaction surface exercised:
 *   - Header counts: "<n> providers · <m> capabilities" (12 providers, 47 caps).
 *   - Default render: every provider section collapsed (defaultOpen=false) → the
 *     capability cards are NOT in the DOM until the section is expanded.
 *   - ProviderSection expand → its CapabilityCards render; collapse → they unmount.
 *     The header "Docs" link stops propagation so it does not toggle the section.
 *   - CapabilityCard expand → description, <pre> snippet, model chips, tier badge,
 *     and the per-card "Docs" anchor; collapse hides them again.
 *   - CopyButton: click → navigator.clipboard.writeText(snippet) → Check icon swap
 *     → resets back to the Copy icon after the 2s timeout (fake timers).
 *   - Search filter: empty (all providers), match by capability NAME, by provider
 *     NAME, by capability DESCRIPTION, by MODEL substring, and the no-match empty
 *     state ("No capabilities match ..."). Empty/whitespace search short-circuits
 *     to the full list.
 *   - Tier badge colour map (free / standard / premium) on expanded cards.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import ModelAPIs from "../ModelAPIs"

// The page now reads GET /v1/model-apis/status via react-query to badge which
// providers are configured. Mock apiFetch to report none connected - that keeps
// the original provider order (the connected-first sort is a no-op) so the
// count/order assertions below stay stable.
vi.mock("../../lib/api", () => ({ apiFetch: vi.fn(() => Promise.resolve({ connected: {} })) }))

// ── Harness ──────────────────────────────────────────────────────────────────

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ModelAPIs />
    </QueryClientProvider>,
  )
}

/** Install a spy-able navigator.clipboard.writeText that resolves. */
function stubClipboard() {
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined)
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
    writable: true,
  })
  return writeText
}

/** Expand a collapsed <ProviderSection> by clicking its header heading. */
async function expandProvider(user: ReturnType<typeof userEvent.setup>, name: string) {
  const heading = screen.getByRole("heading", { name })
  // The clickable region is the header <button> that wraps the heading.
  const btn = heading.closest("button") as HTMLButtonElement
  expect(btn).toBeTruthy()
  await user.click(btn)
  return btn
}

beforeEach(() => {
  stubClipboard()
})

afterEach(() => {
  vi.clearAllMocks()
  vi.useRealTimers()
})

// ── Static shell ─────────────────────────────────────────────────────────────

describe("ModelAPIs - header + provider list shell", () => {
  it("renders the heading and the provider/capability summary counts", () => {
    renderPage()

    const heading = screen.getByRole("heading", { name: "Model APIs", level: 1 })
    expect(heading).toBeInTheDocument()

    // The summary span interleaves text nodes ({n} providers · {m} capabilities),
    // so match on the assembled textContent rather than a single text node.
    // 15 providers (added LM Studio + ElevenLabs + Higgsfield); caps sum to 57.
    const summary = heading.nextElementSibling as HTMLElement
    expect(summary.textContent).toContain("15 providers")
    expect(summary.textContent).toContain("57 capabilities")
  })

  it("lists every provider name as a collapsed section by default", () => {
    renderPage()

    const names = [
      "Anthropic",
      "OpenAI",
      "Google",
      "Mistral",
      "xAI",
      "Cohere",
      "DeepSeek",
      "OpenRouter",
      "Meta Llama",
      "Qwen (Alibaba)",
      "Moonshot AI (Kimi)",
      "NVIDIA NIM",
    ]
    for (const name of names) {
      expect(screen.getByRole("heading", { name, level: 3 })).toBeInTheDocument()
    }

    // Each section shows its capability count chip; the section bodies are
    // collapsed so capability cards are absent. Anthropic has 8 capabilities.
    expect(screen.getByText("8 capabilities")).toBeInTheDocument()
    // Anthropic's "Extended Thinking" capability card should NOT be mounted yet.
    expect(screen.queryByText("Extended Thinking")).not.toBeInTheDocument()
  })

  it("renders a per-provider docs link pointing at the provider docs URL", () => {
    renderPage()
    // Anthropic's section header carries a Docs anchor → docs.anthropic.com.
    const anthropicHeader = screen
      .getByRole("heading", { name: "Anthropic" })
      .closest("button") as HTMLElement
    const docs = within(anthropicHeader).getByRole("link", { name: /Docs/ })
    expect(docs).toHaveAttribute("href", "https://docs.anthropic.com")
    expect(docs).toHaveAttribute("target", "_blank")
  })
})

// ── Provider expand / collapse ───────────────────────────────────────────────

describe("ModelAPIs - provider section expand/collapse", () => {
  it("mounts the capability cards when a provider is expanded and unmounts on collapse", async () => {
    const user = userEvent.setup()
    renderPage()

    expect(screen.queryByText("Extended Thinking")).not.toBeInTheDocument()

    await expandProvider(user, "Anthropic")
    // Anthropic's capability card titles now render.
    expect(screen.getByText("Extended Thinking")).toBeInTheDocument()
    expect(screen.getByText("Computer Use")).toBeInTheDocument()
    expect(screen.getByText("Batch API")).toBeInTheDocument()
    // "Chat Completion" appears across many providers; just assert at least one.
    expect(screen.getAllByText("Chat Completion").length).toBeGreaterThan(0)

    // Collapse again → cards unmount.
    await expandProvider(user, "Anthropic")
    expect(screen.queryByText("Extended Thinking")).not.toBeInTheDocument()
  })

  it("does NOT toggle the section when the header Docs link is clicked (stopPropagation)", async () => {
    const user = userEvent.setup()
    renderPage()

    const header = screen.getByRole("heading", { name: "Google" }).closest("button") as HTMLElement
    const docs = within(header).getByRole("link", { name: /Docs/ })

    // Clicking the docs link must not expand the section.
    await user.click(docs)
    expect(screen.queryByText("Generate Content")).not.toBeInTheDocument()

    // Sanity: clicking the header itself DOES expand it.
    await expandProvider(user, "Google")
    expect(screen.getByText("Generate Content")).toBeInTheDocument()
  })
})

// ── Capability card expand / contents ────────────────────────────────────────

describe("ModelAPIs - capability card details", () => {
  it("reveals description, snippet, model chips, tier badge, and docs link on expand", async () => {
    const user = userEvent.setup()
    renderPage()

    await expandProvider(user, "Anthropic")

    // Card collapsed → description hidden.
    expect(
      screen.queryByText(/Enable chain-of-thought reasoning for complex tasks/),
    ).not.toBeInTheDocument()

    // Expand the "Extended Thinking" capability card.
    const cardBtn = screen.getByText("Extended Thinking").closest("button") as HTMLElement
    await user.click(cardBtn)

    // Description now visible.
    expect(
      screen.getByText(/Enable chain-of-thought reasoning for complex tasks/),
    ).toBeInTheDocument()

    // Snippet renders inside a <pre>.
    const pre = document.querySelector("pre") as HTMLElement
    expect(pre).toBeInTheDocument()
    expect(pre.textContent).toContain("thinking: { type: \"enabled\", budget_tokens: 10000 }")

    // Model chips for Extended Thinking: opus + sonnet (no haiku).
    expect(screen.getByText("claude-opus-4-20250514")).toBeInTheDocument()
    expect(screen.getByText("claude-sonnet-4-20250514")).toBeInTheDocument()

    // Per-card Docs anchor → the capability docs URL.
    const card = cardBtn.closest("div") as HTMLElement
    const cardDocs = within(card).getByRole("link", { name: /Docs/ })
    expect(cardDocs).toHaveAttribute(
      "href",
      "https://docs.anthropic.com/en/docs/build-with-claude/extended-thinking",
    )
  })

  it("renders the tier badge text (standard) on an expanded card", async () => {
    const user = userEvent.setup()
    renderPage()

    await expandProvider(user, "Anthropic")
    const cardBtn = screen.getByText("Extended Thinking").closest("button") as HTMLElement
    // The tier badge ("standard") sits inside the card header button.
    expect(within(cardBtn).getByText("standard")).toBeInTheDocument()
  })

  it("renders 'free' and 'premium' tier badges from the right capabilities", async () => {
    const user = userEvent.setup()
    renderPage()

    // OpenAI has a 'free' (Embeddings) and a 'premium' (Image Generation) capability.
    await expandProvider(user, "OpenAI")

    const freeCard = screen.getByText("Embeddings").closest("button") as HTMLElement
    expect(within(freeCard).getByText("free")).toBeInTheDocument()

    const premiumCard = screen.getByText("Image Generation").closest("button") as HTMLElement
    expect(within(premiumCard).getByText("premium")).toBeInTheDocument()
  })

  it("collapses a capability card on a second click, hiding its description", async () => {
    const user = userEvent.setup()
    renderPage()

    await expandProvider(user, "Anthropic")
    const cardBtn = screen.getByText("Vision").closest("button") as HTMLElement

    await user.click(cardBtn)
    expect(screen.getByText(/Analyze images - extract text/)).toBeInTheDocument()

    await user.click(cardBtn)
    expect(screen.queryByText(/Analyze images - extract text/)).not.toBeInTheDocument()
  })
})

// ── Copy button ──────────────────────────────────────────────────────────────

describe("ModelAPIs - copy button", () => {
  it("copies the snippet to the clipboard and swaps to the check icon, then resets", async () => {
    // Real timers throughout: mixing fake timers with @testing-library waitFor
    // deadlocks (waitFor polls on a frozen timer). The reset uses a 2s setTimeout,
    // so we just wait real time - comfortably inside the per-test timeout below.
    const user = userEvent.setup()
    const writeText = stubClipboard()

    renderPage()

    await expandProvider(user, "Anthropic")
    const cardBtn = screen.getByText("Prompt Caching").closest("button") as HTMLElement
    await user.click(cardBtn)

    // The expanded card body holds the copy button (title="Copy").
    const card = cardBtn.closest("div") as HTMLElement
    const copyBtn = within(card).getByTitle("Copy")

    await user.click(copyBtn)

    // navigator.clipboard.writeText receives the capability's snippet.
    expect(writeText).toHaveBeenCalledTimes(1)
    const arg = writeText.mock.calls[0][0] as string
    expect(arg).toContain("cache_control: { type: \"ephemeral\" }")

    // After the writeText promise resolves, copied flips true → check icon (green).
    await waitFor(() => {
      expect(card.querySelector("svg.text-green-400")).toBeTruthy()
    })

    // The 2s reset timeout flips it back to the un-copied Copy icon.
    await waitFor(
      () => {
        expect(card.querySelector("svg.text-green-400")).toBeFalsy()
      },
      { timeout: 3000 },
    )
  }, 10000)
})

// ── Search filter ────────────────────────────────────────────────────────────

const searchBox = () =>
  screen.getByPlaceholderText("Search by provider, capability, or model name...") as HTMLInputElement

describe("ModelAPIs - search filter", () => {
  it("shows all 15 providers when the search box is empty", () => {
    renderPage()
    expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(15)
  })

  it("treats a whitespace-only query as empty (full list, no empty-state)", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.type(searchBox(), "   ")
    expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(15)
    expect(screen.queryByText(/No capabilities match/)).not.toBeInTheDocument()
  })

  it("filters by provider name (substring match keeps all that provider's caps)", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.type(searchBox(), "cohere")
    const headings = screen.getAllByRole("heading", { level: 3 })
    expect(headings).toHaveLength(1)
    expect(headings[0]).toHaveTextContent("Cohere")
    // Cohere has 3 capabilities; the count chip reflects that.
    expect(screen.getByText("3 capabilities")).toBeInTheDocument()
  })

  it("filters by capability name across providers", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.type(searchBox(), "rerank")
    const headings = screen.getAllByRole("heading", { level: 3 })
    // Only Cohere defines a "Rerank" capability.
    expect(headings).toHaveLength(1)
    expect(headings[0]).toHaveTextContent("Cohere")
    expect(screen.getByText("1 capabilities")).toBeInTheDocument()
  })

  it("filters by capability description text", async () => {
    const user = userEvent.setup()
    renderPage()

    // "diarization" appears only in OpenAI's Speech-to-Text description.
    await user.type(searchBox(), "diarization")
    const headings = screen.getAllByRole("heading", { level: 3 })
    expect(headings).toHaveLength(1)
    expect(headings[0]).toHaveTextContent("OpenAI")
  })

  it("filters by model-name substring (case-sensitive lowercase match)", async () => {
    const user = userEvent.setup()
    renderPage()

    // "whisper-1" is a model only under OpenAI's Speech-to-Text capability.
    await user.type(searchBox(), "whisper")
    const headings = screen.getAllByRole("heading", { level: 3 })
    expect(headings).toHaveLength(1)
    expect(headings[0]).toHaveTextContent("OpenAI")
  })

  it("renders the empty state when nothing matches", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.type(searchBox(), "zzznotamodel")
    expect(screen.queryAllByRole("heading", { level: 3 })).toHaveLength(0)
    expect(screen.getByText('No capabilities match "zzznotamodel"')).toBeInTheDocument()
  })

  it("recovers the full list after the query is cleared", async () => {
    const user = userEvent.setup()
    renderPage()

    await user.type(searchBox(), "rerank")
    expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(1)

    await user.clear(searchBox())
    expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(12)
    expect(screen.queryByText(/No capabilities match/)).not.toBeInTheDocument()
  })
})
