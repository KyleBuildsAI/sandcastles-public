/**
 * Models - the providers/health/usage/pricing dashboard page.
 *
 * Models is a (non-routed-by-params) react-query page that fans out one big
 * read plus a fleet of mutations, all through `apiFetch`:
 *   - useQuery ["models-dashboard"]            → GET /v1/models/dashboard
 *   - useQuery ["models-pending"]              → GET /v1/models/pending (lazy, panel open)
 *   - useQuery ["calibration-runs", name]      → GET /v1/meta-harness/context-health-calibration?model=
 *   - refreshNow  → POST /v1/models/refresh-now
 *   - per-row disable / favorite / threshold  → PATCH /v1/models/<name>
 *   - per-row + bulk health-check             → POST /v1/models/<name>/health-check
 *   - pending approve / reject / bulk         → POST /v1/models/pending/<id>/(approve|reject)
 *   - calibration estimate + run             → POST /v1/meta-harness/context-health-calibration[/estimate]
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path + method so each read
 *     and mutation can be driven independently. A capture sink records POST/PATCH
 *     bodies + the calibration query strings.
 *   - `../../lib/datetime` formatDateTime → identity-ish stub so timezone-locale
 *     drift never breaks an assertion.
 *   - A REAL retry-disabled QueryClientProvider backs useQueryClient so mutation
 *     onSuccess invalidations run against an observable client; we spy on
 *     client.invalidateQueries to assert them.
 *   - navigator.clipboard.writeText → spy (jsdom ships no clipboard).
 *   - window.alert / window.confirm → spies for the bulk-approve + disable paths.
 *
 * The page uses react-router's <Link> only (no useParams/useSearchParams), so we
 * wrap in a MemoryRouter; no <Routes> needed. No websockets, no @xyflow flow
 * editor, no recharts, no markdown - those seams don't exist here.
 *
 * Imports: page lives at src/pages/, tests at src/pages/__tests__/, so the page
 * is "../Models" and lib gains one extra "../".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"

// ── seams ────────────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({ apiFetch: vi.fn() }))
vi.mock("../../lib/datetime", () => ({
  formatDateTime: (v: unknown) => (v ? `DT(${String(v)})` : "-"),
}))

import { apiFetch } from "../../lib/api"
import Models from "../Models"

const apiFetchMock = apiFetch as unknown as Mock

// ── fixtures ─────────────────────────────────────────────────────────────────

interface ModelInfo {
  id: string; name: string; provider: string; litellm_model: string; tier: string
  capabilities: string[]; context_window: number; input_cost_per_million: number
  output_cost_per_million: number; max_tokens: number; latency_tier: string
  fallback: string | null; enabled: boolean
  release_date: string | null; is_alias: boolean; favorited: boolean
  is_free?: boolean
  health_status?: "working" | "failed" | "skipped" | "unknown" | null
  health_error_category?: string | null
  health_error_message?: string | null
  health_latency_ms?: number | null
  health_tested_at?: string | null
  context_health_overrides?: { green?: number; yellow?: number; red?: number } | null
}

function model(over: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id: over.id ?? over.name ?? "m-1",
    name: "claude-opus-4-7",
    provider: "anthropic",
    litellm_model: "anthropic/claude-opus-4-7",
    tier: "frontier",
    capabilities: ["chat", "vision"],
    context_window: 200_000,
    input_cost_per_million: 15,
    output_cost_per_million: 75,
    max_tokens: 8192,
    latency_tier: "balanced",
    fallback: null,
    enabled: true,
    release_date: "2026-04-01",
    is_alias: false,
    favorited: false,
    is_free: false,
    health_status: null,
    health_error_category: null,
    health_error_message: null,
    health_latency_ms: null,
    health_tested_at: null,
    context_health_overrides: null,
    ...over,
  }
}

interface DashboardResponse {
  models: ModelInfo[]
  assistants_by_model: Record<string, unknown[]>
  routing_rules_by_model: Record<string, unknown[]>
  usage_by_model: Record<string, unknown>
  system_usage: Array<{ system: string; model: string; tier: string }>
  litellm_health: "ok" | "error"
  pending_count: number
  last_catalog_refresh: unknown
  resolved_by_name: Record<string, string>
  recent_price_changes: unknown[]
}

function dashboard(over: Partial<DashboardResponse> = {}): DashboardResponse {
  return {
    models: [model()],
    assistants_by_model: {},
    routing_rules_by_model: {},
    usage_by_model: {},
    system_usage: [],
    litellm_health: "ok",
    pending_count: 0,
    last_catalog_refresh: null,
    resolved_by_name: {},
    recent_price_changes: [],
    ...over,
  }
}

interface Captured {
  calls: Array<{ path: string; method: string; body: unknown }>
  calibQueries: string[]
}

interface WireOpts {
  dashboard?: DashboardResponse | (() => Promise<DashboardResponse>)
  pending?: unknown[]
  calibRuns?: unknown[]
  estimate?: number
  /** Override the health-check result keyed by model name; default working. */
  healthResult?: (name: string) => Promise<unknown>
  /** Make /v1/models/dashboard reject (error state). */
  dashboardError?: boolean
}

function wireApi(opts: WireOpts = {}): Captured {
  const cap: Captured = { calls: [], calibQueries: [] }
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method ?? "GET"
    let body: unknown
    if (options?.body) { try { body = JSON.parse(options.body as string) } catch { body = options.body } }
    cap.calls.push({ path, method, body })

    // ── reads ──
    if (path === "/v1/models/dashboard" && method === "GET") {
      if (opts.dashboardError) return Promise.reject(new Error("boom"))
      const d = opts.dashboard ?? dashboard()
      return typeof d === "function" ? (d as () => Promise<DashboardResponse>)() : Promise.resolve(d)
    }
    if (path === "/v1/models/pending" && method === "GET") {
      return Promise.resolve({ pending: opts.pending ?? [] })
    }
    if (path.startsWith("/v1/meta-harness/context-health-calibration?model=") && method === "GET") {
      cap.calibQueries.push(path)
      return Promise.resolve({ runs: opts.calibRuns ?? [] })
    }

    // ── mutations ──
    if (path === "/v1/models/refresh-now" && method === "POST") {
      return Promise.resolve({ enqueued: true })
    }
    if (/\/v1\/models\/[^/]+\/health-check$/.test(path) && method === "POST") {
      const name = decodeURIComponent(path.split("/")[3])
      if (opts.healthResult) return opts.healthResult(name)
      return Promise.resolve({ name, status: "working", latency_ms: 42, error_category: null, error_message: null })
    }
    if (/\/v1\/models\/pending\/[^/]+\/approve$/.test(path) && method === "POST") {
      return Promise.resolve({ approved: true, name: "x" })
    }
    if (/\/v1\/models\/pending\/[^/]+\/reject$/.test(path) && method === "POST") {
      return Promise.resolve({ ok: true })
    }
    if (path === "/v1/meta-harness/context-health-calibration/estimate" && method === "POST") {
      return Promise.resolve({ estimated_cost_usd: opts.estimate ?? 0.1234 })
    }
    if (path === "/v1/meta-harness/context-health-calibration" && method === "POST") {
      return Promise.resolve({ ok: true })
    }
    if (/\/v1\/models\/[^/]+$/.test(path) && method === "PATCH") {
      // disable returns warnings shape; others tolerate it.
      return Promise.resolve({ name: "x", enabled: false, warnings: [] })
    }
    return Promise.resolve(undefined)
  })
  return cap
}

// ── harness ──────────────────────────────────────────────────────────────────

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
  const invalidateSpy = vi.spyOn(client, "invalidateQueries")
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </MemoryRouter>
  )
  const utils = render(<Models />, { wrapper })
  return { client, invalidateSpy, ...utils }
}

let clipboardSpy: Mock
let alertSpy: ReturnType<typeof vi.spyOn>
let confirmSpy: ReturnType<typeof vi.spyOn>

// userEvent.setup() installs its own navigator.clipboard stub, so the two
// copy-button tests re-install our spy AFTER calling setup(). Returns the spy.
function installClipboard(): Mock {
  clipboardSpy = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: clipboardSpy },
    configurable: true,
    writable: true,
  })
  return clipboardSpy
}

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  installClipboard()
  alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {})
  confirmSpy = vi.spyOn(window, "confirm").mockImplementation(() => true)
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
  vi.useRealTimers()
})

// helper: a model card is a div with these classes; query by name within.
// Async so it doubles as a "wait for the dashboard to load" gate - every
// caller awaits it, which also ensures the model's heading has rendered.
//
// The model name also shows up in the bottom UsageTable, so we scope the
// title lookup to the provider-card title span (text-base font-semibold) to
// avoid the duplicate-text ambiguity.
async function cardFor(name: string): Promise<HTMLElement> {
  const heading = await screen.findByText(
    (_content, el) =>
      el?.tagName === "SPAN" &&
      el.className.includes("text-base") &&
      el.className.includes("font-semibold") &&
      el.textContent === name,
  )
  // climb to the card container (p-4 rounded-lg border-zinc-700 bg-zinc-900)
  let el: HTMLElement | null = heading
  while (el && !(el.className?.includes?.("rounded-lg") && el.className?.includes?.("border-zinc-700"))) {
    el = el.parentElement
  }
  if (!el) throw new Error(`no card for ${name}`)
  return el
}

// True when no provider card title span renders for this name (it may still
// appear in the bottom UsageTable, which renders every data.models row).
function hasCardTitle(name: string): boolean {
  return screen.queryAllByText(
    (_content, el) =>
      el?.tagName === "SPAN" &&
      el.className.includes("text-base") &&
      el.className.includes("font-semibold") &&
      el.textContent === name,
  ).length > 0
}

// ── loading / error / populated shell ─────────────────────────────────────────

describe("Models - top-level data states", () => {
  it("renders the loading placeholder before the dashboard resolves", () => {
    wireApi({ dashboard: () => new Promise(() => {}) }) // never resolves
    renderPage()
    expect(screen.getByText("Loading models...")).toBeInTheDocument()
  })

  it("stays on the loading placeholder when the dashboard query errors", async () => {
    wireApi({ dashboardError: true })
    renderPage()
    // retry disabled → query settles to error; component renders the
    // loading fallback (isLoading||!data) since data is undefined.
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/models/dashboard"))
    expect(screen.getByText("Loading models...")).toBeInTheDocument()
  })

  it("renders the header, healthy gateway pill, and search box once loaded", async () => {
    renderPage()
    expect(await screen.findByRole("heading", { name: "Models", level: 1 })).toBeInTheDocument()
    expect(screen.getByText("LiteLLM Gateway Healthy")).toBeInTheDocument()
    expect(screen.getByPlaceholderText(/Search models by name/)).toBeInTheDocument()
  })

  it("shows the unreachable gateway pill when litellm_health is error", async () => {
    wireApi({ dashboard: dashboard({ litellm_health: "error" }) })
    renderPage()
    expect(await screen.findByText("LiteLLM Gateway Unreachable")).toBeInTheDocument()
  })
})

// ── provider bucketing + sections ─────────────────────────────────────────────

describe("Models - provider sections + bucketing", () => {
  it("buckets models into Direct API / OpenRouter / Local / Other and hides aliases", async () => {
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "a", name: "claude-opus-4-7", provider: "anthropic" }),
          model({ id: "b", name: "gpt-5", provider: "openai" }),
          model({ id: "c", name: "or-glm-4", provider: "openrouter" }),
          model({ id: "d", name: "qwen-local", provider: "lm_studio", input_cost_per_million: 0, output_cost_per_million: 0 }),
          model({ id: "e", name: "mystery-model", provider: "cohere" }),
          model({ id: "f", name: "claude-opus", provider: "anthropic", is_alias: true }), // hidden
        ],
      }),
    })
    renderPage()
    expect(await screen.findByText("Direct API · Anthropic")).toBeInTheDocument()
    expect(screen.getByText("Direct API · OpenAI")).toBeInTheDocument()
    expect(screen.getByText("OpenRouter")).toBeInTheDocument()
    expect(screen.getByText("Local LLMs")).toBeInTheDocument()
    expect(screen.getByText("Other")).toBeInTheDocument()
    // alias is filtered out of the provider cards (it still shows in the
    // bottom UsageTable, which lists every data.models row including aliases).
    expect(hasCardTitle("claude-opus")).toBe(false)
    // the OR display name strips the or- prefix + brandless glm leaf
    expect(hasCardTitle("glm-4")).toBe(true)
    // local model card omits the price line (lm_studio)
    const local = await cardFor("qwen-local")
    expect(within(local).queryByText(/1M blended/)).not.toBeInTheDocument()
  })

  it("hides an OpenRouter mirror that duplicates an enabled direct-API row", async () => {
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "a", name: "claude-opus", provider: "anthropic", is_alias: false }),
          model({ id: "b", name: "or-claude-opus", provider: "openrouter" }),
        ],
      }),
    })
    renderPage()
    await screen.findByText("Direct API · Anthropic")
    // or-claude-opus is a duplicate mirror → dropped; OpenRouter section empty → not rendered
    expect(screen.queryByText("OpenRouter")).not.toBeInTheDocument()
  })

  it("floats favorited rows to the top of a provider section", async () => {
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "a", name: "alpha", provider: "openai", favorited: false }),
          model({ id: "b", name: "beta", provider: "openai", favorited: true }),
        ],
      }),
    })
    renderPage()
    await screen.findByText("Direct API · OpenAI")
    const titles = screen.getAllByText(
      (_c, el) =>
        el?.tagName === "SPAN" &&
        el.className.includes("text-base") &&
        el.className.includes("font-semibold") &&
        /^(alpha|beta)$/.test(el.textContent ?? ""),
    ).map((e) => e.textContent)
    expect(titles[0]).toBe("beta")
  })

  it("renders the section spend, model count, and singular/plural", async () => {
    wireApi({
      dashboard: dashboard({
        models: [model({ id: "a", name: "solo", provider: "deepseek" })],
        usage_by_model: { solo: { calls: 3, input_tokens: 1000, output_tokens: 500, cost_usd: 1.5 } },
      }),
    })
    renderPage()
    await screen.findByText("Direct API · DeepSeek")
    expect(screen.getByText(/· 1 model · 30d spend \$1\.5000/)).toBeInTheDocument()
  })
})

// ── model card content + branches ─────────────────────────────────────────────

describe("Models - model card content", () => {
  it("shows pricing, blended cost, Free pill, tier, ctx/max, fallback, capabilities", async () => {
    wireApi({
      dashboard: dashboard({
        models: [model({
          name: "free-row", provider: "openrouter",
          input_cost_per_million: 0, output_cost_per_million: 0, is_free: true,
          tier: "fast", context_window: 32_000, max_tokens: 4096,
          fallback: "gpt-5", capabilities: ["chat", "tools"],
        })],
      }),
    })
    renderPage()
    const card = await cardFor("free-row")
    expect(within(card).getByText("Free")).toBeInTheDocument()
    expect(within(card).getByText("fast")).toBeInTheDocument()
    expect(within(card).getByText(/ctx: 32K/)).toBeInTheDocument()
    expect(within(card).getByText(/max: 4K/)).toBeInTheDocument()
    expect(within(card).getByText(/fallback: gpt-5/)).toBeInTheDocument()
    expect(within(card).getByText("chat")).toBeInTheDocument()
    expect(within(card).getByText("tools")).toBeInTheDocument()
  })

  it("renders usage line when present and the no-usage italic fallback otherwise", async () => {
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "u", name: "used", provider: "openai" }),
          model({ id: "n", name: "unused", provider: "openai" }),
        ],
        usage_by_model: { used: { calls: 9, input_tokens: 2_000_000, output_tokens: 1000, cost_usd: 0.5 } },
      }),
    })
    renderPage()
    expect(within(await cardFor("used")).getByText(/calls/)).toBeInTheDocument()
    expect(within(await cardFor("unused")).getByText("No usage (30d)")).toBeInTheDocument()
  })

  it("renders assistant chips with default star and disabled dimming, else No assistants", async () => {
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "a", name: "with-asst", provider: "openai" }),
          model({ id: "b", name: "no-asst", provider: "openai" }),
        ],
        assistants_by_model: {
          "with-asst": [
            { slug: "router", name: "Router", is_default: true, enabled: true },
            { slug: "off", name: "Off", is_default: false, enabled: false },
          ],
        },
      }),
    })
    renderPage()
    const card = await cardFor("with-asst")
    expect(within(card).getByText(/@router/)).toBeInTheDocument()
    expect(within(card).getByText(/@off/)).toBeInTheDocument()
    expect(within(await cardFor("no-asst")).getByText("No assistants")).toBeInTheDocument()
  })

  it("renders a price-drop indicator when a recent price change lowered the blend", async () => {
    wireApi({
      dashboard: dashboard({
        models: [model({ name: "dropper", provider: "openai" })],
        recent_price_changes: [
          { model_name: "dropper", prev_input: 20, prev_output: 80, new_input: 5, new_output: 10, changed_at: "2026-05-01", source: "openrouter" },
          { model_name: "dropper", prev_input: 99, prev_output: 99, new_input: 1, new_output: 1, changed_at: "2026-01-01", source: "x" }, // older dup ignored
        ],
      }),
    })
    renderPage()
    const card = await cardFor("dropper")
    expect(within(card).getByText(/price dropped/)).toBeInTheDocument()
  })

  it("renders a price-rise indicator when the blend increased", async () => {
    wireApi({
      dashboard: dashboard({
        models: [model({ name: "riser", provider: "openai" })],
        recent_price_changes: [
          { model_name: "riser", prev_input: 1, prev_output: 1, new_input: 50, new_output: 50, changed_at: "2026-05-02", source: "x" },
        ],
      }),
    })
    renderPage()
    expect(within(await cardFor("riser")).getByText(/price rose/)).toBeInTheDocument()
  })
})

// ── health badge branches ─────────────────────────────────────────────────────

describe("Models - HealthBadge", () => {
  it("renders Working / Failed / Not tested badges and the inline error text", async () => {
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "w", name: "ok-model", provider: "openai", health_status: "working", health_latency_ms: 120, health_tested_at: "2026-05-28T00:00:00Z" }),
          model({ id: "f", name: "bad-model", provider: "openai", health_status: "failed", health_error_category: "auth_error", health_error_message: "401 Unauthorized from upstream", health_tested_at: "2026-05-28T00:00:00Z" }),
          model({ id: "u", name: "new-model", provider: "openai", health_status: null }),
        ],
      }),
    })
    renderPage()
    expect(within(await cardFor("ok-model")).getByText("Working")).toBeInTheDocument()
    const bad = await cardFor("bad-model")
    expect(within(bad).getByText(/Failed: auth error/)).toBeInTheDocument()
    expect(within(bad).getByText("401 Unauthorized from upstream")).toBeInTheDocument()
    expect(within(await cardFor("new-model")).getByText("Not tested")).toBeInTheDocument()
  })

  it("copies the failed-error payload to the clipboard via the per-card Copy button", async () => {
    const user = userEvent.setup()
    installClipboard()
    wireApi({
      dashboard: dashboard({
        models: [model({ name: "bad", provider: "openai", health_status: "failed", health_error_category: "rate_limit", health_error_message: "429", health_tested_at: "2026-05-28T00:00:00Z" })],
      }),
    })
    renderPage()
    const card = await cardFor("bad")
    await user.click(within(card).getByRole("button", { name: /Copy error/ }))
    expect(clipboardSpy).toHaveBeenCalledTimes(1)
    expect(clipboardSpy.mock.calls[0][0]).toContain("Category: rate_limit")
    await waitFor(() => expect(within(card).getByText("Copied")).toBeInTheDocument())
  })

  it("runs a single-row health check and invalidates the model selectors", async () => {
    const user = userEvent.setup()
    wireApi({ dashboard: dashboard({ models: [model({ name: "probe-me", provider: "openai", health_status: null })] }) })
    const { invalidateSpy } = renderPage()
    const card = await cardFor("probe-me")
    await user.click(within(card).getByRole("button", { name: /Test/ }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/models/probe-me/health-check", { method: "POST" }),
    )
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["models-dashboard"] }),
    )
  })
})

// ── page-level Copy all errors ────────────────────────────────────────────────

describe("Models - Copy all errors", () => {
  it("is hidden when no model has failed", async () => {
    renderPage()
    await screen.findByRole("heading", { name: "Models" })
    expect(screen.queryByRole("button", { name: /Copy all errors/ })).not.toBeInTheDocument()
  })

  it("dumps every failed model and shows Copied feedback", async () => {
    const user = userEvent.setup()
    installClipboard()
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "f1", name: "fail-one", provider: "openai", health_status: "failed", health_error_message: "boom1" }),
          model({ id: "f2", name: "fail-two", provider: "openai", health_status: "failed", health_error_message: "boom2" }),
        ],
      }),
    })
    renderPage()
    const btn = await screen.findByRole("button", { name: /Copy all errors \(2\)/ })
    await user.click(btn)
    expect(clipboardSpy).toHaveBeenCalledTimes(1)
    const payload = clipboardSpy.mock.calls[0][0] as string
    expect(payload).toContain("fail-one")
    expect(payload).toContain("fail-two")
    expect(payload).toContain("2 failed models")
  })
})

// ── search ─────────────────────────────────────────────────────────────────────

describe("Models - search filter", () => {
  it("filters by name and shows the N-of-M counter", async () => {
    const user = userEvent.setup()
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "a", name: "claude-opus", provider: "anthropic" }),
          model({ id: "b", name: "gpt-5", provider: "openai" }),
        ],
      }),
    })
    renderPage()
    await screen.findByText("Direct API · Anthropic")
    await user.type(screen.getByPlaceholderText(/Search models/), "gpt")
    expect(screen.queryByText("Direct API · Anthropic")).not.toBeInTheDocument()
    expect(screen.getByText("Direct API · OpenAI")).toBeInTheDocument()
    expect(screen.getByText("1 of 2")).toBeInTheDocument()
  })

  it("clears the search with the X button", async () => {
    const user = userEvent.setup()
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "a", name: "claude-opus", provider: "anthropic" }),
          model({ id: "b", name: "gpt-5", provider: "openai" }),
        ],
      }),
    })
    renderPage()
    await screen.findByText("Direct API · Anthropic")
    await user.type(screen.getByPlaceholderText(/Search models/), "gpt")
    expect(screen.queryByText("Direct API · Anthropic")).not.toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Clear search" }))
    expect(await screen.findByText("Direct API · Anthropic")).toBeInTheDocument()
  })
})

// ── favorite + disable mutations ───────────────────────────────────────────────

describe("Models - favorite + disable", () => {
  it("toggles favorite with a PATCH of the new flag", async () => {
    const user = userEvent.setup()
    const cap = wireApi({ dashboard: dashboard({ models: [model({ name: "fav-me", provider: "openai", favorited: false })] }) })
    renderPage()
    const card = await cardFor("fav-me")
    await user.click(within(card).getByRole("button", { name: "Favorite model" }))
    await waitFor(() => {
      const patch = cap.calls.find((c) => c.path === "/v1/models/fav-me" && c.method === "PATCH")
      expect(patch?.body).toEqual({ favorited: true })
    })
  })

  it("disables a model and surfaces returned warnings via alert", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockReset()
    const cap: Captured = { calls: [], calibQueries: [] }
    apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
      const method = options?.method ?? "GET"
      let body: unknown
      if (options?.body) { try { body = JSON.parse(options.body as string) } catch { body = options.body } }
      cap.calls.push({ path, method, body })
      if (path === "/v1/models/dashboard") return Promise.resolve(dashboard({ models: [model({ name: "drop-me", provider: "openai" })] }))
      if (path === "/v1/models/pending") return Promise.resolve({ pending: [] })
      if (path === "/v1/models/drop-me" && method === "PATCH") {
        return Promise.resolve({ name: "drop-me", enabled: false, warnings: ["Assistant @x lost its default"] })
      }
      return Promise.resolve(undefined)
    })
    const { invalidateSpy } = renderPage()
    const card = await cardFor("drop-me")
    await user.click(within(card).getByRole("button", { name: "Disable model" }))
    await waitFor(() => expect(alertSpy).toHaveBeenCalledWith("Assistant @x lost its default"))
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["models-dashboard"] })
  })
})

// ── context-health overrides editor + calibration ──────────────────────────────

describe("Models - ContextHealthOverridesEditor", () => {
  it("shows the defaults summary collapsed and the threshold inputs when expanded", async () => {
    const user = userEvent.setup()
    wireApi({ dashboard: dashboard({ models: [model({ name: "thr", provider: "openai", context_health_overrides: null })] }) })
    renderPage()
    const card = await cardFor("thr")
    expect(within(card).getByText(/defaults \(25\/60\/100\)/)).toBeInTheDocument()
    await user.click(within(card).getByText(/Health thresholds:/))
    // three number inputs appear
    const inputs = within(card).getAllByRole("spinbutton")
    expect(inputs.length).toBeGreaterThanOrEqual(3)
  })

  it("shows a custom override summary and saves a PATCH of the three values", async () => {
    const user = userEvent.setup()
    const cap = wireApi({ dashboard: dashboard({ models: [model({ name: "thr2", provider: "openai", context_health_overrides: { green: 30, yellow: 65, red: 95 } })] }) })
    renderPage()
    const card = await cardFor("thr2")
    expect(within(card).getByText("G30/Y65/R95")).toBeInTheDocument()
    await user.click(within(card).getByText(/Health thresholds:/))
    await user.click(within(card).getByRole("button", { name: "Save" }))
    await waitFor(() => {
      const patch = cap.calls.find((c) => c.path === "/v1/models/thr2" && c.method === "PATCH")
      expect((patch?.body as { context_health_overrides: unknown }).context_health_overrides).toEqual({ green: 30, yellow: 65, red: 95 })
    })
  })

  it("disables Save and shows a validation message when ordering is invalid", async () => {
    const user = userEvent.setup()
    wireApi({ dashboard: dashboard({ models: [model({ name: "thr3", provider: "openai" })] }) })
    renderPage()
    const card = await cardFor("thr3")
    await user.click(within(card).getByText(/Health thresholds:/))
    const [green] = within(card).getAllByRole("spinbutton")
    await user.clear(green)
    await user.type(green, "90") // green(90) > yellow(60) → invalid
    expect(within(card).getByText("Need green < yellow < red.")).toBeInTheDocument()
    expect(within(card).getByRole("button", { name: "Save" })).toBeDisabled()
  })

  it("resets to defaults with a PATCH of null when an override exists", async () => {
    const user = userEvent.setup()
    const cap = wireApi({ dashboard: dashboard({ models: [model({ name: "thr4", provider: "openai", context_health_overrides: { green: 10, yellow: 20, red: 30 } })] }) })
    renderPage()
    const card = await cardFor("thr4")
    await user.click(within(card).getByText(/Health thresholds:/))
    await user.click(within(card).getByRole("button", { name: "Reset" }))
    await waitFor(() => {
      const patch = cap.calls.find((c) => c.path === "/v1/models/thr4" && c.method === "PATCH")
      expect((patch?.body as { context_health_overrides: unknown }).context_health_overrides).toBeNull()
    })
  })

  it("fetches calibration runs on expand and renders a completed probe summary", async () => {
    const user = userEvent.setup()
    const cap = wireApi({
      dashboard: dashboard({ models: [model({ name: "cal", provider: "openai", context_window: 200_000 })] }),
      calibRuns: [{
        id: "r1", model_name: "cal", status: "complete",
        test_size_tokens_low: 4000, test_size_tokens_high: 64000, trials_per_size: 3,
        accuracy_low: 0.95, accuracy_high: 0.6, cost_estimate_usd: 0.2, cost_actual_usd: 0.1234,
        error_message: null, created_at: "2026-05-28T00:00:00Z", completed_at: "2026-05-28T00:05:00Z",
      }],
    })
    renderPage()
    const card = await cardFor("cal")
    await user.click(within(card).getByText(/Health thresholds:/))
    await waitFor(() => expect(cap.calibQueries.length).toBeGreaterThan(0))
    expect(cap.calibQueries[0]).toContain("model=cal")
    expect(await within(card).findByText(/Last probe/)).toBeInTheDocument()
    expect(within(card).getByText("95%")).toBeInTheDocument()
  })

  it("opens the calibration cost-confirm dialog and runs the probe on confirm", async () => {
    const user = userEvent.setup()
    const cap = wireApi({
      dashboard: dashboard({ models: [model({ name: "cal2", provider: "openai" })] }),
      estimate: 0.5,
      calibRuns: [],
    })
    const { invalidateSpy } = renderPage()
    const card = await cardFor("cal2")
    await user.click(within(card).getByText(/Health thresholds:/))
    await user.click(await within(card).findByRole("button", { name: "Calibrate" }))
    // estimate POST fires, then confirm dialog appears
    await waitFor(() =>
      expect(cap.calls.some((c) => c.path === "/v1/meta-harness/context-health-calibration/estimate" && c.method === "POST")).toBe(true),
    )
    const dialogTitle = await screen.findByText("Run calibration probe?")
    expect(dialogTitle).toBeInTheDocument()
    expect(screen.getByText(/\$0\.5000/)).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Run probe" }))
    await waitFor(() =>
      expect(cap.calls.some((c) => c.path === "/v1/meta-harness/context-health-calibration" && c.method === "POST")).toBe(true),
    )
    await waitFor(() => expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["calibration-runs", "cal2"] }))
  })

  it("cancels the calibration dialog via the backdrop without running", async () => {
    const user = userEvent.setup()
    const cap = wireApi({ dashboard: dashboard({ models: [model({ name: "cal3", provider: "openai" })] }), estimate: 0.2 })
    renderPage()
    const card = await cardFor("cal3")
    await user.click(within(card).getByText(/Health thresholds:/))
    await user.click(await within(card).findByRole("button", { name: "Calibrate" }))
    await screen.findByText("Run calibration probe?")
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByText("Run calibration probe?")).not.toBeInTheDocument())
    expect(cap.calls.some((c) => c.path === "/v1/meta-harness/context-health-calibration" && c.method === "POST")).toBe(false)
  })
})

// ── pending panel ──────────────────────────────────────────────────────────────

describe("Models - PendingPanel", () => {
  it("is hidden when pending_count is 0", async () => {
    renderPage()
    await screen.findByRole("heading", { name: "Models" })
    expect(screen.queryByText(/Pending models/)).not.toBeInTheDocument()
  })

  it("renders the collapsed banner with a count and lazily loads on Review", async () => {
    const user = userEvent.setup()
    wireApi({
      dashboard: dashboard({ pending_count: 1 }),
      pending: [{
        id: "p1", upstream_id: "anthropic/claude-x", proposed_name: "claude-x", provider: "anthropic",
        proposed_tier: "frontier", proposed_input_cost: 10, proposed_output_cost: 30,
        proposed_context_window: 100000, proposed_max_tokens: 4096, proposed_litellm_model: "anthropic/claude-x",
        capabilities: ["streaming", "_hidden"], metadata: {}, status: "pending", discovered_at: "2026-05-28",
        proposed_release_date: "2020-01-01", // old → not within 6 months
      }],
    })
    renderPage()
    expect(await screen.findByText("Pending models (1)")).toBeInTheDocument()
    // list not requested until panel opens
    expect(apiFetchMock).not.toHaveBeenCalledWith("/v1/models/pending")
    await user.click(screen.getByRole("button", { name: "Review" }))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/models/pending"))
    expect(await screen.findByText("claude-x")).toBeInTheDocument()
    // hidden underscore cap filtered out, visible cap shown
    expect(screen.getByText("streaming")).toBeInTheDocument()
    expect(screen.queryByText("_hidden")).not.toBeInTheDocument()
  })

  it("approves and rejects individual pending models", async () => {
    const user = userEvent.setup()
    wireApi({
      dashboard: dashboard({ pending_count: 1 }),
      pending: [{
        id: "p9", upstream_id: "x/y", proposed_name: "ymodel", provider: "openrouter",
        proposed_tier: "fast", proposed_input_cost: 0, proposed_output_cost: 0,
        proposed_context_window: 8000, proposed_max_tokens: 2048, proposed_litellm_model: "x/y",
        capabilities: [], metadata: {}, status: "pending", discovered_at: "2026-05-28",
        proposed_release_date: "2019-01-01",
      }],
    })
    renderPage()
    await user.click(await screen.findByRole("button", { name: "Review" }))
    await screen.findByText("ymodel")
    await user.click(screen.getByRole("button", { name: "Approve" }))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/models/pending/p9/approve", { method: "POST" }))
    await user.click(screen.getByRole("button", { name: "Reject" }))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/models/pending/p9/reject", { method: "POST" }))
  })

  it("bulk-approves recent (≤6mo) models with the confirm dialog and progress", async () => {
    // Real timers: the walker spaces calls 250ms apart, so two items add up
    // to ~250ms of real delay - comfortably inside the 1s waitFor budget.
    const user = userEvent.setup()
    const recentDate = new Date()
    recentDate.setMonth(recentDate.getMonth() - 1)
    const iso = recentDate.toISOString().slice(0, 10)
    wireApi({
      dashboard: dashboard({ pending_count: 2 }),
      pending: [
        { id: "r1", upstream_id: "a/b", proposed_name: "recent-one", provider: "openrouter", proposed_tier: "fast", proposed_input_cost: 1, proposed_output_cost: 1, proposed_context_window: 8000, proposed_max_tokens: 2048, proposed_litellm_model: "a/b", capabilities: [], metadata: {}, status: "pending", discovered_at: iso, proposed_release_date: iso },
        { id: "r2", upstream_id: "c/d", proposed_name: "recent-two", provider: "openrouter", proposed_tier: "fast", proposed_input_cost: 1, proposed_output_cost: 1, proposed_context_window: 8000, proposed_max_tokens: 2048, proposed_litellm_model: "c/d", capabilities: [], metadata: {}, status: "pending", discovered_at: iso, proposed_release_date: iso },
      ],
    })
    renderPage()
    await user.click(await screen.findByRole("button", { name: "Review" }))
    const bulkBtn = await screen.findByRole("button", { name: /Approve All Models Released in the Last 6 Months/ })
    await user.click(bulkBtn)
    expect(confirmSpy).toHaveBeenCalled()
    // walk both recent ids with the 250ms pacing between them
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/models/pending/r1/approve", { method: "POST" }))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/models/pending/r2/approve", { method: "POST" }), { timeout: 2000 })
  })
})

// ── catalog refresher + bulk health-check ──────────────────────────────────────

describe("Models - catalog refresher toolbar", () => {
  it("renders the never-run copy when last_catalog_refresh is null", async () => {
    renderPage()
    expect(await screen.findByText(/catalog refresher hasn't run yet/)).toBeInTheDocument()
  })

  it("renders the last-refresh summary including a price-sync note", async () => {
    wireApi({
      dashboard: dashboard({
        last_catalog_refresh: { fetched_at: "2026-05-28T00:00:00Z", staged_count: 3, skipped_count: 2, model_count: 70, price_updates: 2 },
      }),
    })
    renderPage()
    expect(await screen.findByText(/last refreshed DT\(/)).toBeInTheDocument()
    expect(screen.getByText(/70 upstream \/ staged 3 \/ skipped 2/)).toBeInTheDocument()
    expect(screen.getByText(/synced 2 price changes/)).toBeInTheDocument()
  })

  it("Refresh now enqueues a refresh and walks every enabled model", async () => {
    const user = userEvent.setup()
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "a", name: "claude-x", provider: "anthropic" }),
          model({ id: "b", name: "gpt-x", provider: "openai" }),
        ],
      }),
    })
    renderPage()
    await screen.findByText("Direct API · Anthropic")
    await user.click(screen.getByRole("button", { name: "Refresh now" }))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/models/refresh-now", { method: "POST" }))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/models/claude-x/health-check", { method: "POST" }))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/models/gpt-x/health-check", { method: "POST" }))
  })
})

describe("Models - connection-health toolbar", () => {
  it("Test all enabled walks every model and renders the working/failed summary", async () => {
    const user = userEvent.setup()
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "a", name: "good", provider: "openai" }),
          model({ id: "b", name: "bad", provider: "openai" }),
        ],
      }),
      healthResult: (name) =>
        Promise.resolve(
          name === "bad"
            ? { name, status: "failed", latency_ms: 0, error_category: "auth_error", error_message: "401" }
            : { name, status: "working", latency_ms: 10, error_category: null, error_message: null },
        ),
    })
    renderPage()
    await screen.findByText("Direct API · OpenAI")
    await user.click(screen.getByRole("button", { name: /Test all enabled/ }))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/models/good/health-check", { method: "POST" }))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/models/bad/health-check", { method: "POST" }))
    await waitFor(() => expect(screen.getByText("1 working")).toBeInTheDocument())
    expect(screen.getByText("1 failed")).toBeInTheDocument()
  })

  it("Retest failed only walks models with failed status", async () => {
    const user = userEvent.setup()
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "a", name: "okmodel", provider: "openai", health_status: "working" }),
          model({ id: "b", name: "failmodel", provider: "openai", health_status: "failed", health_error_message: "x" }),
        ],
      }),
    })
    renderPage()
    await screen.findByText("Direct API · OpenAI")
    await user.click(screen.getByRole("button", { name: "Retest failed" }))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/models/failmodel/health-check", { method: "POST" }))
    // okmodel (working) is never retested
    expect(apiFetchMock).not.toHaveBeenCalledWith("/v1/models/okmodel/health-check", { method: "POST" })
  })

  it("Retest failed with no failures records a 0/0 summary without any probe", async () => {
    const user = userEvent.setup()
    wireApi({ dashboard: dashboard({ models: [model({ name: "all-good", provider: "openai", health_status: "working" })] }) })
    renderPage()
    await screen.findByText("Direct API · OpenAI")
    await user.click(screen.getByRole("button", { name: "Retest failed" }))
    await waitFor(() => expect(screen.getByText("0 working")).toBeInTheDocument())
    expect(apiFetchMock).not.toHaveBeenCalledWith("/v1/models/all-good/health-check", { method: "POST" })
  })
})

// ── footer surfaces: disabled link, system map, usage table, routing rules ──────

describe("Models - footer surfaces", () => {
  it("renders the disabled-models link with empty + populated copy", async () => {
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "a", name: "live", provider: "openai", enabled: true }),
          model({ id: "b", name: "dead", provider: "openai", enabled: false }),
        ],
      }),
    })
    renderPage()
    const link = await screen.findByRole("link", { name: /Disabled models/ })
    expect(link).toHaveAttribute("href", "/models/disabled")
    expect(within(link).getByText(/1 disabled/)).toBeInTheDocument()
  })

  it("renders the system → model mapping rows", async () => {
    wireApi({
      dashboard: dashboard({
        system_usage: [
          { system: "router", model: "claude-opus", tier: "frontier" },
          { system: "summarizer", model: "gpt-mini", tier: "fast" },
        ],
      }),
    })
    renderPage()
    expect(await screen.findByText("Internal System → Model Mapping")).toBeInTheDocument()
    expect(screen.getByText("router")).toBeInTheDocument()
    expect(screen.getByText("summarizer")).toBeInTheDocument()
  })

  it("renders the sortable usage table and reorders rows on header click", async () => {
    const user = userEvent.setup()
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "a", name: "cheap", provider: "openai" }),
          model({ id: "b", name: "pricey", provider: "openai" }),
        ],
        usage_by_model: {
          cheap: { calls: 1, input_tokens: 100, output_tokens: 50, cost_usd: 0.10 },
          pricey: { calls: 5, input_tokens: 9000, output_tokens: 9000, cost_usd: 9.99 },
        },
      }),
    })
    renderPage()
    const tableHeading = await screen.findByText("Usage (Last 30 Days)")
    const table = tableHeading.closest("div") as HTMLElement
    // default sort = cost desc → pricey first
    let bodyRows = within(table).getAllByRole("row").slice(1, 3)
    expect(within(bodyRows[0]).getByText("pricey")).toBeInTheDocument()
    // click Model header → name asc → cheap first
    await user.click(within(table).getByRole("button", { name: /Model/ }))
    bodyRows = within(table).getAllByRole("row").slice(1, 3)
    expect(within(bodyRows[0]).getByText("cheap")).toBeInTheDocument()
    // total row
    expect(within(table).getByText("Total")).toBeInTheDocument()
  })

  it("flips sort direction when clicking the active header twice", async () => {
    const user = userEvent.setup()
    wireApi({
      dashboard: dashboard({
        models: [
          model({ id: "a", name: "aaa", provider: "openai" }),
          model({ id: "b", name: "zzz", provider: "openai" }),
        ],
      }),
    })
    renderPage()
    const tableHeading = await screen.findByText("Usage (Last 30 Days)")
    const table = tableHeading.closest("div") as HTMLElement
    const nameHeader = within(table).getByRole("button", { name: /Model/ })
    await user.click(nameHeader) // asc → aaa first
    let rows = within(table).getAllByRole("row").slice(1, 3)
    expect(within(rows[0]).getByText("aaa")).toBeInTheDocument()
    await user.click(nameHeader) // desc → zzz first
    rows = within(table).getAllByRole("row").slice(1, 3)
    expect(within(rows[0]).getByText("zzz")).toBeInTheDocument()
  })

  it("renders routing rules per model with ON/OFF pills", async () => {
    wireApi({
      dashboard: dashboard({
        routing_rules_by_model: {
          "claude-opus": [
            { id: "r1", name: "high-priority", priority: 1, enabled: true },
            { id: "r2", name: "fallback", priority: 9, enabled: false },
          ],
        },
      }),
    })
    renderPage()
    expect(await screen.findByText("Routing Rules by Model")).toBeInTheDocument()
    expect(screen.getByText(/p1 - high-priority/)).toBeInTheDocument()
    expect(screen.getByText("ON")).toBeInTheDocument()
    expect(screen.getByText("OFF")).toBeInTheDocument()
  })
})
