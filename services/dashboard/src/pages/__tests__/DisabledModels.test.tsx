/**
 * DisabledModels - /models/disabled route page coverage.
 *
 * DisabledModels is a simple read+mutate route component:
 *   - useQuery(["models-dashboard"]) → apiFetch("/v1/models/dashboard") feeds the
 *     model list; the page filters to `!enabled && !is_alias`, applies a text
 *     filter, and buckets the survivors by provider.
 *   - useMutation(reenable) → apiFetch PATCH /v1/models/<name> {enabled:true};
 *     on success it invalidates four query keys and clears the confirm state.
 *   - A back <Link to="/models"> (real react-router Link kept via MemoryRouter).
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path. The dashboard GET is
 *     pinned per test; the PATCH is asserted on for the re-enable flow.
 *   - A REAL retry-disabled QueryClientProvider backs useQuery/useMutation and
 *     the onSuccess invalidations.
 *
 * Branch surface exercised:
 *   - Loading branch ("Loading…" while data is undefined).
 *   - Empty branch ("No disabled models.") when nothing is disabled (enabled
 *     rows and aliases are filtered out).
 *   - Populated: provider bucketing + PROVIDER_LABELS known vs. raw fallback,
 *     per-provider "<n> disabled" counts, header "<n> disabled" summary.
 *   - displayModelName: openrouter "or-<brand>-..." stripping vs. plain names
 *     vs. non-openrouter "or-" left intact.
 *   - TIER_COLORS known (fast/balanced/frontier) vs. unknown fallback.
 *   - fmtReleaseDate: full ISO → MM-DD-YYYY, null → "-", malformed → ymd.
 *   - releaseDateToneClass: recent (emerald), >12mo (red), mid (yellow), null "".
 *   - Cost line present for normal providers, omitted for lm_studio; blendedCost.
 *   - Free badge present only when is_free.
 *   - Filter input narrows by name / provider / tier and can empty the list.
 *   - Approve → Confirm re-enable → PATCH call with the model NAME (not id),
 *     and Approve → Cancel returns to the Approve button.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention. The test lives in src/pages/__tests__/,
 * so the page is "../DisabledModels" and lib gains one extra "../".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../lib/api"
import DisabledModels from "../DisabledModels"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface ModelInfo {
  id: string
  name: string
  provider: string
  litellm_model: string
  tier: string
  capabilities: string[]
  context_window: number
  input_cost_per_million: number
  output_cost_per_million: number
  max_tokens: number
  latency_tier: string
  fallback: string | null
  enabled: boolean
  release_date: string | null
  is_alias: boolean
  is_free?: boolean
}

function model(over: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id: "m-1",
    name: "claude-sonnet",
    provider: "anthropic",
    litellm_model: "anthropic/claude-sonnet",
    tier: "balanced",
    capabilities: ["text"],
    context_window: 200000,
    input_cost_per_million: 3,
    output_cost_per_million: 15,
    max_tokens: 8192,
    latency_tier: "fast",
    fallback: null,
    enabled: false,
    release_date: "2026-03-01T00:00:00Z",
    is_alias: false,
    is_free: false,
    ...over,
  }
}

/** Helper: an ISO date `n` months back from now (used for tone-class branches). */
function monthsAgoISO(n: number): string {
  const d = new Date()
  d.setMonth(d.getMonth() - n)
  return d.toISOString().slice(0, 10)
}

/** Route apiFetch: dashboard GET returns the supplied models; PATCH resolves. */
function wireApi(models: ModelInfo[] | undefined, opts: { dashboardError?: Error } = {}) {
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    if (path === "/v1/models/dashboard") {
      if (opts.dashboardError) return Promise.reject(opts.dashboardError)
      return Promise.resolve({ models: models ?? [] })
    }
    if (path.startsWith("/v1/models/") && options?.method === "PATCH") {
      return Promise.resolve({ ok: true })
    }
    return Promise.resolve(undefined)
  })
}

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
}

function renderPage() {
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/models/disabled"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  const utils = render(<DisabledModels />, { wrapper })
  return { client, ...utils }
}

const filterInput = () =>
  screen.getByPlaceholderText("Filter by name, provider, tier…") as HTMLInputElement

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi([])
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Loading branch ───────────────────────────────────────────────────────────

describe("DisabledModels - loading", () => {
  it("shows the loading placeholder while the dashboard query has no data", () => {
    // Never-resolving dashboard fetch keeps data undefined → loading branch.
    apiFetchMock.mockImplementation((path: string) => {
      if (path === "/v1/models/dashboard") return new Promise<never>(() => {})
      return Promise.resolve(undefined)
    })
    renderPage()
    expect(screen.getByText("Loading…")).toBeInTheDocument()
    // Heading not yet rendered during loading.
    expect(screen.queryByRole("heading", { name: "Disabled models" })).not.toBeInTheDocument()
  })
})

// ── Empty branch ─────────────────────────────────────────────────────────────

describe("DisabledModels - empty state", () => {
  it("renders the empty copy when there are no disabled models at all", async () => {
    wireApi([])
    renderPage()
    expect(await screen.findByText("No disabled models.")).toBeInTheDocument()
    expect(
      screen.getByText("Disable a model from the Models page and it'll appear here."),
    ).toBeInTheDocument()
    // Header still shows a zero count and the back link.
    expect(screen.getByText(/0 disabled · re-enable requires/)).toBeInTheDocument()
    expect(screen.getByRole("link", { name: /Models/ })).toHaveAttribute("href", "/models")
  })

  it("filters out enabled models and aliases so they never show as disabled", async () => {
    wireApi([
      model({ id: "enabled-1", name: "active-model", enabled: true }),
      model({ id: "alias-1", name: "alias-model", enabled: false, is_alias: true }),
    ])
    renderPage()
    // Both are excluded → empty state, count 0.
    expect(await screen.findByText("No disabled models.")).toBeInTheDocument()
    expect(screen.getByText(/0 disabled/)).toBeInTheDocument()
    expect(screen.queryByText("active-model")).not.toBeInTheDocument()
    expect(screen.queryByText("alias-model")).not.toBeInTheDocument()
  })

  it("falls back to the dashboard query error → still resolves to the loading guard", async () => {
    // dashboardError rejects; data stays undefined → page stays on the loading
    // guard (no data, isLoading flips false but `!data` keeps the placeholder).
    wireApi([], { dashboardError: new Error("boom") })
    renderPage()
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/models/dashboard"))
    expect(screen.getByText("Loading…")).toBeInTheDocument()
  })
})

// ── Populated: grouping, labels, counts ──────────────────────────────────────

describe("DisabledModels - provider grouping", () => {
  it("buckets disabled rows by provider with known labels and a raw fallback", async () => {
    wireApi([
      model({ id: "a1", name: "claude-haiku", provider: "anthropic", tier: "fast" }),
      model({ id: "a2", name: "claude-opus", provider: "anthropic", tier: "frontier" }),
      model({ id: "o1", name: "gpt-x", provider: "openai", tier: "balanced" }),
      model({ id: "z1", name: "mystery-model", provider: "wizard_ai", tier: "balanced" }),
    ])
    renderPage()

    // Known provider labels.
    expect(await screen.findByRole("heading", { name: "Anthropic" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "OpenAI" })).toBeInTheDocument()
    // Unknown provider → raw provider key as the heading.
    expect(screen.getByRole("heading", { name: "wizard_ai" })).toBeInTheDocument()

    // Header summary count = 4 disabled.
    expect(screen.getByText(/4 disabled · re-enable/)).toBeInTheDocument()

    // The Anthropic group shows a per-group "2 disabled" pill.
    const anthropicGroup = screen
      .getByRole("heading", { name: "Anthropic" })
      .closest("div.rounded-lg") as HTMLElement
    expect(within(anthropicGroup).getByText("2 disabled")).toBeInTheDocument()
    expect(within(anthropicGroup).getByText("claude-haiku")).toBeInTheDocument()
    expect(within(anthropicGroup).getByText("claude-opus")).toBeInTheDocument()
  })

  it("maps the google + gemini providers both to the 'Google Gemini' label", async () => {
    wireApi([
      model({ id: "g1", name: "gemini-pro", provider: "gemini" }),
      model({ id: "g2", name: "gemini-flash", provider: "google" }),
    ])
    renderPage()
    // Two separate buckets (gemini, google) each rendering the same label.
    const headings = await screen.findAllByRole("heading", { name: "Google Gemini" })
    expect(headings).toHaveLength(2)
  })
})

// ── displayModelName branches ────────────────────────────────────────────────

describe("DisabledModels - display name", () => {
  it("strips the 'or-<brand>-' prefix for OpenRouter mirrors", async () => {
    wireApi([
      model({ id: "or1", name: "or-anthropic-claude-3", provider: "openrouter" }),
      model({ id: "or2", name: "or-meta-llama-llama-3", provider: "openrouter" }),
      model({ id: "or3", name: "or-bareword", provider: "openrouter" }),
    ])
    renderPage()
    const group = (await screen.findByRole("heading", { name: "OpenRouter" })).closest(
      "div.rounded-lg",
    ) as HTMLElement
    // "or-anthropic-claude-3" → "claude-3"; "or-meta-llama-llama-3" → "llama-3".
    expect(within(group).getByText("claude-3")).toBeInTheDocument()
    expect(within(group).getByText("llama-3")).toBeInTheDocument()
    // "or-bareword" has no brand prefix after "or-" → just "bareword".
    expect(within(group).getByText("bareword")).toBeInTheDocument()
  })

  it("leaves non-openrouter names (and openrouter names without 'or-') untouched", async () => {
    wireApi([
      model({ id: "n1", name: "or-anthropic-keepme", provider: "anthropic" }),
      model({ id: "n2", name: "plain-name", provider: "openrouter" }),
    ])
    renderPage()
    // provider !== openrouter → "or-anthropic-keepme" left as-is.
    expect(await screen.findByText("or-anthropic-keepme")).toBeInTheDocument()
    // openrouter but not startsWith "or-" → "plain-name" left as-is.
    expect(screen.getByText("plain-name")).toBeInTheDocument()
  })
})

// ── tier colors + cost + free + release date ─────────────────────────────────

describe("DisabledModels - row metadata", () => {
  it("applies known tier colors and an unknown-tier fallback", async () => {
    wireApi([
      model({ id: "t1", name: "m-fast", provider: "anthropic", tier: "fast" }),
      model({ id: "t2", name: "m-balanced", provider: "anthropic", tier: "balanced" }),
      model({ id: "t3", name: "m-frontier", provider: "anthropic", tier: "frontier" }),
      model({ id: "t4", name: "m-weird", provider: "anthropic", tier: "experimental" }),
    ])
    renderPage()
    await screen.findByText("m-fast")

    // Each tier word renders inside its row's badge span.
    expect(screen.getByText("fast").className).toContain("bg-blue-500/20")
    expect(screen.getByText("balanced").className).toContain("bg-yellow-500/20")
    expect(screen.getByText("frontier").className).toContain("bg-purple-500/20")
    // Unknown tier → zinc fallback.
    expect(screen.getByText("experimental").className).toContain("bg-zinc-700")
  })

  it("renders the blended cost line for normal providers and omits it for lm_studio", async () => {
    wireApi([
      model({
        id: "c1",
        name: "paid",
        provider: "anthropic",
        input_cost_per_million: 4,
        output_cost_per_million: 8,
      }),
      model({ id: "c2", name: "local", provider: "lm_studio" }),
    ])
    renderPage()
    await screen.findByText("paid")

    // blended = 4*0.75 + 8*0.25 = 5.00; the cost line carries that.
    expect(screen.getByText(/blended \$5\.00/)).toBeInTheDocument()
    expect(screen.getByText(/\$4\.00 \/ \$8\.00 per 1M/)).toBeInTheDocument()

    // lm_studio row exists but has no cost line.
    const localGroup = (await screen.findByRole("heading", { name: "Local LLMs" })).closest(
      "div.rounded-lg",
    ) as HTMLElement
    expect(within(localGroup).getByText("local")).toBeInTheDocument()
    expect(within(localGroup).queryByText(/per 1M/)).not.toBeInTheDocument()
  })

  it("shows the Free badge only when is_free is set", async () => {
    wireApi([
      model({ id: "f1", name: "free-one", provider: "openrouter", is_free: true }),
      model({ id: "f2", name: "paid-one", provider: "openrouter", is_free: false }),
    ])
    renderPage()
    await screen.findByText("free-one")
    expect(screen.getByText("Free")).toBeInTheDocument()
    // Only one Free badge across the two rows.
    expect(screen.getAllByText("Free")).toHaveLength(1)
  })

  it("formats release dates and tones them recent / stale / old / unknown", async () => {
    wireApi([
      // Full ISO → MM-DD-YYYY, recent (within 6mo) → emerald.
      model({ id: "d1", name: "recent", provider: "anthropic", release_date: monthsAgoISO(1) }),
      // ~9 months ago → between 6 and 12 → yellow.
      model({ id: "d2", name: "mid", provider: "anthropic", release_date: monthsAgoISO(9) }),
      // ~24 months ago → older than 12 → red, with a known fixed format.
      model({
        id: "d3",
        name: "old",
        provider: "anthropic",
        release_date: "2020-01-15T00:00:00Z",
      }),
      // null → "-" and no tone class.
      model({ id: "d4", name: "nulldate", provider: "anthropic", release_date: null }),
      // malformed (no day) → returned as-is ymd, empty tone.
      model({ id: "d5", name: "weirddate", provider: "anthropic", release_date: "2025-07" }),
    ])
    renderPage()
    await screen.findByText("recent")

    // Fixed old date formats to MM-DD-YYYY and tones red.
    const oldStamp = screen.getByText("01-15-2020")
    expect(oldStamp.className).toContain("text-red-400")

    // null release → em dash placeholder.
    expect(screen.getByText("-")).toBeInTheDocument()

    // Malformed "2025-07" has only 2 parts → fmtReleaseDate returns the ymd slice
    // ("2025-07") unchanged; tone class is "" (no tone color).
    const weird = screen.getByText("2025-07")
    expect(weird.className).not.toContain("text-")

    // Recent row toned emerald (date string is dynamic, so locate via the row).
    const recentRow = screen.getByText("recent").closest("div.px-4") as HTMLElement
    expect(recentRow.querySelector(".text-emerald-400")).toBeTruthy()
    // Mid row toned yellow.
    const midRow = screen.getByText("mid").closest("div.px-4") as HTMLElement
    expect(midRow.querySelector(".text-yellow-400")).toBeTruthy()
  })
})

// ── Filter ───────────────────────────────────────────────────────────────────

describe("DisabledModels - filter", () => {
  it("narrows by display name, provider, and tier, and can empty the list", async () => {
    const user = userEvent.setup()
    wireApi([
      model({ id: "x1", name: "claude-haiku", provider: "anthropic", tier: "fast" }),
      model({ id: "x2", name: "gpt-zoom", provider: "openai", tier: "frontier" }),
      model({ id: "x3", name: "or-deepseek-chat", provider: "openrouter", tier: "balanced" }),
    ])
    renderPage()
    await screen.findByText("claude-haiku")

    // Filter by a name fragment → only the matching row survives.
    await user.type(filterInput(), "haiku")
    await waitFor(() => expect(screen.queryByText("gpt-zoom")).not.toBeInTheDocument())
    expect(screen.getByText("claude-haiku")).toBeInTheDocument()
    // Header count reflects the filtered set.
    expect(screen.getByText(/1 disabled · re-enable/)).toBeInTheDocument()

    // Filter by provider → matches the openai row.
    await user.clear(filterInput())
    await user.type(filterInput(), "openai")
    await waitFor(() => expect(screen.getByText("gpt-zoom")).toBeInTheDocument())
    expect(screen.queryByText("claude-haiku")).not.toBeInTheDocument()

    // Filter by tier → matches the openrouter balanced row (display name strip).
    await user.clear(filterInput())
    await user.type(filterInput(), "balanced")
    await waitFor(() => expect(screen.getByText("chat")).toBeInTheDocument())
    expect(screen.queryByText("gpt-zoom")).not.toBeInTheDocument()

    // No-match filter → empty state appears.
    await user.clear(filterInput())
    await user.type(filterInput(), "zzz-nothing")
    await waitFor(() => expect(screen.getByText("No disabled models.")).toBeInTheDocument())
  })

  it("matches on the raw name even when the displayed name is stripped", async () => {
    const user = userEvent.setup()
    wireApi([
      model({ id: "r1", name: "or-anthropic-claude-3", provider: "openrouter", tier: "fast" }),
    ])
    renderPage()
    // Displayed as "claude-3" but the raw name still contains "anthropic".
    await screen.findByText("claude-3")
    await user.type(filterInput(), "anthropic")
    await waitFor(() => expect(screen.getByText("claude-3")).toBeInTheDocument())
    // Scope to the header summary ("…· re-enable") - the per-group pill also
    // reads "1 disabled".
    expect(screen.getByText(/1 disabled · re-enable/)).toBeInTheDocument()
  })
})

// ── Re-enable mutation flow ──────────────────────────────────────────────────

describe("DisabledModels - re-enable flow", () => {
  it("Approve → Confirm fires a PATCH with the model NAME and invalidates queries", async () => {
    const user = userEvent.setup()
    wireApi([model({ id: "re-1", name: "claude sonnet/v2", provider: "anthropic" })])
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("claude sonnet/v2")
    // Approve reveals the confirm/cancel pair.
    await user.click(screen.getByRole("button", { name: "Approve" }))
    expect(screen.getByRole("button", { name: "Confirm re-enable" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Confirm re-enable" }))

    // PATCH is sent against the URL-encoded model NAME (not the id), enabled:true.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/models/claude%20sonnet%2Fv2",
        expect.objectContaining({ method: "PATCH", body: JSON.stringify({ enabled: true }) }),
      ),
    )

    // onSuccess invalidates the dashboard + the three generate caches.
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["models-dashboard"] }),
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["models-for-draw-generate"] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["models-for-schedule-generate"] })
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["models-for-workflow-generate"] })

    // After success the confirm state clears → back to the Approve button.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument(),
    )
  })

  it("Approve → Cancel returns to the Approve button without any PATCH", async () => {
    const user = userEvent.setup()
    wireApi([model({ id: "re-2", name: "cancel-me", provider: "anthropic" })])
    renderPage()

    await screen.findByText("cancel-me")
    await user.click(screen.getByRole("button", { name: "Approve" }))
    await user.click(screen.getByRole("button", { name: "Cancel" }))

    // Back to Approve, and no PATCH ever issued.
    expect(screen.getByRole("button", { name: "Approve" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Confirm re-enable" })).not.toBeInTheDocument()
    const patchCall = apiFetchMock.mock.calls.find(
      (c) => (c[1] as RequestInit | undefined)?.method === "PATCH",
    )
    expect(patchCall).toBeUndefined()
  })

  it("only the approved row enters the confirm state when multiple rows exist", async () => {
    const user = userEvent.setup()
    wireApi([
      model({ id: "rowa", name: "row-a", provider: "anthropic" }),
      model({ id: "rowb", name: "row-b", provider: "anthropic" }),
    ])
    renderPage()
    await screen.findByText("row-a")

    // Two Approve buttons; click the first only.
    const approveButtons = screen.getAllByRole("button", { name: "Approve" })
    expect(approveButtons).toHaveLength(2)
    await user.click(approveButtons[0])

    // Exactly one row switched to the confirm pair.
    expect(screen.getAllByRole("button", { name: "Confirm re-enable" })).toHaveLength(1)
    expect(screen.getAllByRole("button", { name: "Approve" })).toHaveLength(1)
  })
})
