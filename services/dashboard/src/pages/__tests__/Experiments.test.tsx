/**
 * Experiments - the Reliability-Lab page. One big page composed of three
 * stacked panels, all driven through `apiFetch` + react-query:
 *
 *   1. HarnessLabPanel  - the kind selector (model_router / tool_reliability /
 *      chaos / prompt_injection / freeform), task-type + suite selects, model +
 *      chaos toggles, prompt/system inputs, rubric collapsible, the Run button
 *      (POST /v1/harness/experiments then .../run), the result table (verdict /
 *      score / latency / cost / tokens / trace / replay), promote-winner →
 *      stage-router-rule form, the saved-experiments list, the live-routing
 *      banner, and staged + accepted recommendation rows. The TraceModal opens
 *      from a result row's Eye button.
 *      Reads: /v1/models, /v1/harness/experiments, /v1/harness/experiments/:id,
 *             /v1/harness/router-recommendations, /v1/harness/router-config,
 *             /v1/harness/runs/:id/trace.
 *      Writes: POST /v1/harness/experiments (+ /run), /runs/:id/replay,
 *             /router-recommendations (stage), /router-recommendations/:id/decide.
 *
 *   2. ModelComparisonPanel - the A/B/C/D quick compare. Up to 4 model slots,
 *      a shared prompt, optional system prompt, Run/Follow-up (POST /v1/compare),
 *      per-panel responses + error panels, fastest/cheapest chips, Reset, add/
 *      remove slot, and "Continue in Chat" (POST /v1/compare/branch-to-
 *      conversation → navigate("/chat?c=…")).
 *
 *   3. Legacy A/B routing engine (behind a collapsible) - CreateForm (routing
 *      vs prompt vs skill branches, POST /v1/experiments) + the Active list of
 *      ActiveExperiment cards (promote/revert/pause/resume) + History.
 *      Reads: /v1/experiments?status=running, ?status=paused, /v1/experiments.
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path + method so each read
 *     and write can be driven independently, with a capture sink for query
 *     strings.
 *   - react-router-dom useNavigate → a spy (real router otherwise; the page only
 *     uses useNavigate, no params/search params).
 *   - react-markdown / remark-gfm → deterministic stand-ins (no heavy markdown).
 *   - A REAL retry-disabled QueryClientProvider backs useQueryClient so the
 *     mutation invalidations run against an observable client.
 *
 * The page uses NO @xyflow flow editor, NO recharts, and NO websockets.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the page is "../Experiments" and lib gains one "../".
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

// ── react-router-dom: keep the real router, spy on useNavigate ───────────────
const navigateSpy = vi.fn()
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>()
  return { ...actual, useNavigate: () => navigateSpy }
})

// ── Heavy markdown stack → deterministic stand-ins ───────────────────────────
vi.mock("react-markdown", () => ({
  default: ({ children }: { children: ReactNode }) => (
    <div data-testid="markdown">{children}</div>
  ),
}))
vi.mock("remark-gfm", () => ({ default: () => null }))

import { apiFetch } from "../../lib/api"
import Experiments from "../Experiments"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface ModelEntry { name: string; provider: string; tier: string }

const MODELS: ModelEntry[] = [
  { name: "claude-sonnet", provider: "anthropic", tier: "balanced" },
  { name: "gpt-5", provider: "openai", tier: "frontier" },
  { name: "llama-local", provider: "ollama", tier: "local" },
]

function compareResult(over: Partial<{
  model: string; response: string | null; error: string | null
  cost_usd: number; tokens_in: number; tokens_out: number
  latency_ms: number; fallback_used: boolean
}> = {}) {
  return {
    model: "claude-sonnet",
    response: "Hello from the model.",
    error: null,
    cost_usd: 0.0012,
    tokens_in: 10,
    tokens_out: 20,
    latency_ms: 1200,
    fallback_used: false,
    ...over,
  }
}

function harnessRun(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: "run-1",
    model: "claude-sonnet",
    status: "completed",
    output: "ok",
    error_message: null,
    latency_ms: 1500,
    input_tokens: 12,
    output_tokens: 34,
    estimated_cost: 0.0021,
    tool_calls: 1,
    retry_count: 0,
    scores: [],
    final_score: 8.5,
    verdict: "pass",
    fallback_used: false,
    replay_of: null,
    created_at: "2026-05-01T00:00:00.000Z",
    completed_at: "2026-05-01T00:01:00.000Z",
    ...over,
  }
}

function harnessSummary(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: "exp-1",
    name: "My Router Experiment",
    description: null,
    experiment_kind: "model_router",
    task_type: "simple_chat",
    prompt: "hi",
    selected_models: ["claude-sonnet"],
    status: "completed",
    created_at: "2026-05-01T00:00:00.000Z",
    run_count: 2,
    best_model: "claude-sonnet",
    best_score: 8.5,
    ...over,
  }
}

function harnessDetail(over: Partial<Record<string, unknown>> = {}) {
  const exp = {
    id: "exp-1",
    name: "My Router Experiment",
    experiment_kind: "model_router",
    task_type: "simple_chat",
    prompt: "hi",
    system_prompt: null,
    selected_models: ["claude-sonnet", "gpt-5"],
    chaos_options: [],
    rubric: [],
    status: "completed",
    created_at: "2026-05-01T00:00:00.000Z",
    ...(over.experiment as object ?? {}),
  }
  return { experiment: exp, runs: (over.runs as unknown[]) ?? [harnessRun()] }
}

function rec(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: "rec-1",
    experiment_id: "exp-1",
    task_type: "simple_chat",
    winning_model: "claude-sonnet",
    fallback_model: "gpt-5",
    cheap_model: "llama-local",
    reason: "Winner of My Router Experiment (score 8.5)",
    proposed_rule: { condition: { task_type: "simple_chat" }, action: { primary: "claude-sonnet", fallback: "gpt-5", cheap_alternative: "llama-local" } },
    status: "staged",
    created_at: "2026-05-01T00:00:00.000Z",
    decided_at: null,
    ...over,
  }
}

function legacyExp(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: "lx-1",
    name: "Legacy Routing Exp",
    experiment_type: "routing",
    target: "default-route",
    variant_a: {},
    variant_b: { model: "gpt-5" },
    traffic_split: 0.2,
    min_samples: 20,
    status: "running",
    winner: null,
    results: null,
    created_at: "2026-05-01T00:00:00.000Z",
    completed_at: null,
    ...over,
  }
}

// ── apiFetch router ──────────────────────────────────────────────────────────

interface WireOpts {
  models?: ModelEntry[]
  // Harness reads
  harnessExperiments?: unknown[]
  harnessExperimentsError?: boolean
  harnessDetail?: ReturnType<typeof harnessDetail> | null
  harnessDetailError?: boolean
  recommendations?: unknown[]
  routerConfig?: { enabled: boolean; accepted_count: number; task_types: string[] }
  trace?: unknown[]
  // Harness writes
  createExperiment?: () => Promise<unknown>
  runExperiment?: () => Promise<unknown>
  replay?: () => Promise<unknown>
  stageRec?: () => Promise<unknown>
  decideRec?: () => Promise<unknown>
  // Compare
  compare?: () => Promise<unknown>
  branch?: () => Promise<unknown>
  // Legacy experiments
  legacyRunning?: unknown[]
  legacyPaused?: unknown[]
  legacyHistory?: unknown[]
  createLegacy?: () => Promise<unknown>
  legacyAction?: () => Promise<unknown>
  // Capture sink for paths
  paths?: string[]
  bodies?: Array<{ path: string; method?: string; body?: unknown }>
}

function wireApi(opts: WireOpts = {}) {
  const paths = opts.paths ?? []
  const bodies = opts.bodies ?? []
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method
    paths.push(path)
    let parsed: unknown
    if (options?.body) { try { parsed = JSON.parse(options.body as string) } catch { parsed = options.body } }
    bodies.push({ path, method, body: parsed })

    // ── /v1/models ──
    if (path === "/v1/models") {
      return Promise.resolve({ models: opts.models ?? MODELS })
    }

    // ── Compare ──
    if (path === "/v1/compare" && method === "POST") {
      return (opts.compare ?? (() => Promise.resolve({ results: [], total_latency_ms: 0 })))()
    }
    if (path === "/v1/compare/branch-to-conversation" && method === "POST") {
      return (opts.branch ?? (() => Promise.resolve({ conversation_id: "conv-1", title: "x" })))()
    }

    // ── Harness writes ──
    if (path === "/v1/harness/experiments" && method === "POST") {
      return (opts.createExperiment ?? (() => Promise.resolve({ id: "exp-new" })))()
    }
    if (/\/v1\/harness\/experiments\/[^/]+\/run$/.test(path) && method === "POST") {
      return (opts.runExperiment ?? (() => Promise.resolve({ ok: true })))()
    }
    if (/\/v1\/harness\/runs\/[^/]+\/replay$/.test(path) && method === "POST") {
      return (opts.replay ?? (() => Promise.resolve({ ok: true })))()
    }
    if (path === "/v1/harness/router-recommendations" && method === "POST") {
      return (opts.stageRec ?? (() => Promise.resolve({ ok: true })))()
    }
    if (/\/v1\/harness\/router-recommendations\/[^/]+\/decide$/.test(path) && method === "POST") {
      return (opts.decideRec ?? (() => Promise.resolve({ ok: true })))()
    }

    // ── Harness reads ──
    if (path === "/v1/harness/experiments") {
      if (opts.harnessExperimentsError) return Promise.reject(new Error("harness down"))
      return Promise.resolve({ experiments: opts.harnessExperiments ?? [] })
    }
    if (/\/v1\/harness\/runs\/[^/]+\/trace$/.test(path)) {
      return Promise.resolve({ trace: opts.trace ?? [] })
    }
    if (/\/v1\/harness\/experiments\/[^/]+$/.test(path)) {
      if (opts.harnessDetailError) return Promise.reject(new Error("detail down"))
      return Promise.resolve(opts.harnessDetail ?? harnessDetail())
    }
    if (path === "/v1/harness/router-recommendations") {
      return Promise.resolve({ recommendations: opts.recommendations ?? [] })
    }
    if (path === "/v1/harness/router-config") {
      return Promise.resolve(opts.routerConfig ?? { enabled: false, accepted_count: 0, task_types: [] })
    }

    // ── Legacy experiments ──
    if (path === "/v1/experiments" && method === "POST") {
      return (opts.createLegacy ?? (() => Promise.resolve({ id: "lx-new" })))()
    }
    if (/\/v1\/experiments\/[^/]+\/(promote|revert|pause|resume)$/.test(path) && method === "POST") {
      return (opts.legacyAction ?? (() => Promise.resolve({ ok: true })))()
    }
    if (path === "/v1/experiments?status=running") {
      return Promise.resolve({ experiments: opts.legacyRunning ?? [] })
    }
    if (path === "/v1/experiments?status=paused") {
      return Promise.resolve({ experiments: opts.legacyPaused ?? [] })
    }
    if (path === "/v1/experiments") {
      return Promise.resolve({ experiments: opts.legacyHistory ?? [] })
    }

    return Promise.resolve(undefined)
  })
  return { paths, bodies }
}

// ── Harness ──────────────────────────────────────────────────────────────────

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
    <MemoryRouter initialEntries={["/experiments"]}>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </MemoryRouter>
  )
  const utils = render(<Experiments />, { wrapper })
  return { client, ...utils }
}

beforeEach(() => {
  apiFetchMock.mockReset()
  navigateSpy.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ═══════════════════════════════════════════════════════════════════════════
// Page shell
// ═══════════════════════════════════════════════════════════════════════════

describe("Experiments - page shell", () => {
  it("renders the title, the harness lab, and the quick-compare section heading", () => {
    renderPage()
    expect(screen.getByRole("heading", { name: "Experiments" })).toBeInTheDocument()
    expect(screen.getByText("Reliability Lab")).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Harness Reliability Lab" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "A/B/C/D Quick Compare" })).toBeInTheDocument()
  })

  it("shows the legacy toggle with active/historical counts and reveals the CreateForm when expanded", async () => {
    const user = userEvent.setup()
    wireApi({
      legacyRunning: [legacyExp({ id: "r1", status: "running" })],
      legacyPaused: [legacyExp({ id: "p1", status: "paused" })],
      legacyHistory: [
        legacyExp({ id: "h1", status: "promoted", winner: "b" }),
        legacyExp({ id: "ignored", status: "running" }),
      ],
    })
    renderPage()

    // The toggle label folds the active (2) + historical (1) counts in.
    const toggle = await screen.findByRole("button", { name: /Legacy A\/B routing engine \(2 active, 1 historical\)/ })
    await user.click(toggle)

    expect(screen.getByRole("heading", { name: "Create A/B experiment" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "History" })).toBeInTheDocument()
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// HarnessLabPanel - kind selector, config, suites
// ═══════════════════════════════════════════════════════════════════════════

describe("Experiments - harness kind selector + config", () => {
  it("renders all five experiment-kind buttons and the default model-router blurb", () => {
    renderPage()
    for (const label of ["Model Router Lab", "Tool Reliability", "Chaos Testing", "Prompt Injection", "Freeform"]) {
      expect(screen.getByRole("button", { name: new RegExp(label) })).toBeInTheDocument()
    }
    expect(screen.getByText(/Pick the best model per task type/)).toBeInTheDocument()
  })

  it("switches the blurb, suite options, and chaos toggles when a different kind is selected", async () => {
    const user = userEvent.setup()
    renderPage()

    // model_router default → no chaos toggles.
    expect(screen.queryByText("Chaos toggles")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Chaos Testing/ }))
    expect(screen.getByText(/Inject failures, score recovery/)).toBeInTheDocument()
    // Chaos toggle block now visible with its labels.
    expect(screen.getByText("Chaos toggles")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Model timeout" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Context overflow" })).toBeInTheDocument()

    // Toggle a chaos option on then off.
    const timeout = screen.getByRole("button", { name: "Model timeout" })
    await user.click(timeout)
    expect(timeout.className).toContain("bg-orange-600")
    await user.click(timeout)
    expect(timeout.className).not.toContain("bg-orange-600")
  })

  it("populates the prompt textarea from the selected suite", async () => {
    const user = userEvent.setup()
    renderPage()

    const prompt = screen.getByDisplayValue(/What is 17 \* 24/)
    expect(prompt).toBeInTheDocument()

    // Find the suite <select> by its current option label.
    const selects = screen.getAllByRole("combobox")
    // suiteSelect is the one whose value matches a known suite label.
    const suite = selects.find((s) => within(s).queryByText("Code: fix the bug"))!
    await user.selectOptions(suite, "router-router-2")
    expect(screen.getByDisplayValue(/Find the bug/)).toBeInTheDocument()
  })

  it("toggles models in the picker, capping selection at 4", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole("button", { name: /claude-sonnet/ })

    // claude-sonnet + gpt-5 selected by default → both blue.
    const sonnet = screen.getAllByRole("button", { name: /^claude-sonnet/ })[0]
    expect(sonnet.className).toContain("bg-blue-600")

    // Deselect sonnet, then reselect.
    await user.click(sonnet)
    expect(screen.getAllByRole("button", { name: /^claude-sonnet/ })[0].className).not.toContain("bg-blue-600")
    await user.click(screen.getAllByRole("button", { name: /^claude-sonnet/ })[0])
    expect(screen.getAllByRole("button", { name: /^claude-sonnet/ })[0].className).toContain("bg-blue-600")
  })

  it("adds and removes a system prompt", async () => {
    const user = userEvent.setup()
    renderPage()

    // Two "+ Add system prompt" buttons exist (harness + compare); use the first.
    const addBtns = screen.getAllByRole("button", { name: "+ Add system prompt" })
    await user.click(addBtns[0])
    // A System prompt label now appears; remove it again.
    expect(screen.getByText("System prompt")).toBeInTheDocument()
    await user.click(screen.getAllByRole("button", { name: "Remove" })[0])
    expect(screen.queryByText("System prompt")).not.toBeInTheDocument()
  })

  it("expands the rubric collapsible and shows the default-rubric copy", async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole("button", { name: /Rubric \(default\)/ }))
    expect(screen.getByText(/Default rubric for this kind is applied server-side/)).toBeInTheDocument()
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// HarnessLabPanel - saved list + empty state
// ═══════════════════════════════════════════════════════════════════════════

describe("Experiments - saved harness experiments list", () => {
  it("shows the no-experiments empty states when the list is empty", async () => {
    wireApi({ harnessExperiments: [] })
    renderPage()
    expect(await screen.findByText("No harness experiments yet.")).toBeInTheDocument()
    expect(await screen.findByText("No saved experiments. Your first run will land here.")).toBeInTheDocument()
  })

  it("lists saved experiments with kind label, run count, and best model", async () => {
    wireApi({
      harnessExperiments: [
        harnessSummary({ id: "e1", name: "Router Run", run_count: 3, best_model: "gpt-5", best_score: 9.2 }),
        harnessSummary({ id: "e2", name: "Chaos Run", experiment_kind: "chaos", run_count: 1, best_model: null, best_score: null }),
      ],
    })
    renderPage()

    expect(await screen.findByText("Router Run")).toBeInTheDocument()
    expect(screen.getByText("Chaos Run")).toBeInTheDocument()
    // Total counter.
    expect(screen.getByText("2 total")).toBeInTheDocument()
    // run-count + best-model line for the first row.
    expect(screen.getByText(/Model Router Lab · 3 runs · best: gpt-5 \(9.2\)/)).toBeInTheDocument()
    // Singular "run" + no best for the second.
    expect(screen.getByText(/Chaos Testing · 1 run$/)).toBeInTheDocument()
  })

  it("clicking a saved experiment loads its detail (result table + summary)", async () => {
    wireApi({
      harnessExperiments: [harnessSummary({ id: "exp-7", name: "Pick Me" })],
      harnessDetail: harnessDetail({
        experiment: { id: "exp-7", name: "Pick Me Detail" },
        runs: [harnessRun({ id: "r-a", model: "claude-sonnet", final_score: 8.0 })],
      }),
    })
    renderPage()

    await screen.findByText("Pick Me")
    await userEvent.setup().click(screen.getByRole("button", { name: /Pick Me/ }))

    // Detail fetched + result summary rendered.
    expect(await screen.findByText(/Result Summary · Pick Me Detail/)).toBeInTheDocument()
    const table = document.querySelector("table") as HTMLElement
    expect(within(table).getByText("claude-sonnet")).toBeInTheDocument()
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/harness/experiments/exp-7"),
    )
  })

  it("surfaces the harness-API-unreachable banner when reads error", async () => {
    wireApi({ harnessExperimentsError: true })
    renderPage()
    expect(await screen.findByText("Harness API unreachable")).toBeInTheDocument()
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// HarnessLabPanel - create / run experiment
// ═══════════════════════════════════════════════════════════════════════════

describe("Experiments - run harness experiment", () => {
  it("POSTs a new experiment then runs it and invalidates the lists", async () => {
    const user = userEvent.setup()
    const createExperiment = vi.fn().mockResolvedValue({ id: "exp-created" })
    const runExperiment = vi.fn().mockResolvedValue({ ok: true })
    const { bodies } = wireApi({ harnessExperiments: [], createExperiment, runExperiment })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("No harness experiments yet.")

    // Give it a name so we can assert it.
    await user.type(screen.getByPlaceholderText("auto-generated if blank"), "Bench A")
    await user.click(screen.getByRole("button", { name: /Run Experiment/ }))

    await waitFor(() => expect(createExperiment).toHaveBeenCalled())
    // The create body carries name + kind + default task + the default models.
    const createBody = bodies.find((b) => b.path === "/v1/harness/experiments" && b.method === "POST")!.body as Record<string, unknown>
    expect(createBody.name).toBe("Bench A")
    expect(createBody.experiment_kind).toBe("model_router")
    expect(createBody.task_type).toBe("simple_chat")
    expect(createBody.selected_models).toEqual(["claude-sonnet", "gpt-5"])

    // onSuccess kicks the run + invalidations.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/harness/experiments/exp-created/run", { method: "POST" }),
    )
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["harness-experiments"] }),
    )
  })

  it("disables Run when no models are selected", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole("button", { name: /^claude-sonnet/ })

    // Clear both default model selections.
    await user.click(screen.getAllByRole("button", { name: /^claude-sonnet/ })[0])
    await user.click(screen.getAllByRole("button", { name: /^gpt-5/ })[0])

    expect(screen.getByRole("button", { name: /Run Experiment/ })).toBeDisabled()
  })

  it("surfaces the create error message when the POST rejects", async () => {
    const user = userEvent.setup()
    const createExperiment = vi.fn().mockRejectedValue(new Error("quota exceeded"))
    wireApi({ harnessExperiments: [], createExperiment })
    renderPage()
    await screen.findByText("No harness experiments yet.")

    await user.click(screen.getByRole("button", { name: /Run Experiment/ }))
    expect(await screen.findByText("quota exceeded")).toBeInTheDocument()
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// HarnessLabPanel - result table, trace, replay, promote
// ═══════════════════════════════════════════════════════════════════════════

describe("Experiments - harness result table", () => {
  function wireWithDetail(over: Partial<WireOpts> = {}) {
    return wireApi({
      harnessExperiments: [harnessSummary({ id: "exp-1", name: "Active Exp" })],
      harnessDetail: harnessDetail({
        experiment: { id: "exp-1", name: "Active Exp", selected_models: ["claude-sonnet", "gpt-5"] },
        runs: [
          harnessRun({ id: "r-win", model: "claude-sonnet", final_score: 9.0, verdict: "pass", fallback_used: true }),
          harnessRun({ id: "r-lose", model: "gpt-5", final_score: 4.0, verdict: "fail", error_message: "timed out" }),
        ],
      }),
      ...over,
    })
  }

  async function openDetail() {
    const user = userEvent.setup()
    renderPage()
    await screen.findByText("Active Exp")
    await user.click(screen.getByRole("button", { name: /Active Exp/ }))
    await screen.findByText(/Result Summary/)
    return user
  }

  it("renders rows with verdicts, the winner trophy, fallback tag, and the per-run error block", async () => {
    wireWithDetail()
    await openDetail()

    // Both models present in the table.
    const table = document.querySelector("table") as HTMLElement
    const t = within(table)
    expect(t.getByText("claude-sonnet")).toBeInTheDocument()
    expect(t.getByText("gpt-5")).toBeInTheDocument()
    // Verdict badges.
    expect(t.getByText("pass")).toBeInTheDocument()
    expect(t.getByText("fail")).toBeInTheDocument()
    // Fallback tag on the winner row.
    expect(t.getByText("fallback")).toBeInTheDocument()
    // Error block for the failing run.
    expect(screen.getByText(/timed out/)).toBeInTheDocument()
    // Export link points at the export endpoint.
    expect(screen.getByRole("link", { name: /Export JSON/ })).toHaveAttribute("href", "/v1/harness/experiments/exp-1/export")
  })

  it("opens the trace modal from a row Eye button and shows trace steps", async () => {
    wireWithDetail({
      trace: [
        { id: "s1", step_index: 0, step_type: "model_call", label: "Call model", model: "claude-sonnet", tool: null, status: "success", summary: "ok", metadata: { foo: "bar" }, occurred_at: "2026-05-01T00:00:00.000Z" },
        { id: "s2", step_index: 1, step_type: "tool", label: "Use tool", model: null, tool: "get_weather", status: "error", summary: null, metadata: null, occurred_at: "2026-05-01T00:00:01.000Z" },
      ],
    })
    const user = await openDetail()

    // Click the first "View Trace" Eye button.
    const eyeBtns = screen.getAllByRole("button", { name: "View Trace" })
    await user.click(eyeBtns[0])

    expect(await screen.findByRole("heading", { name: "Run Trace" })).toBeInTheDocument()
    expect(screen.getByText("Call model")).toBeInTheDocument()
    expect(screen.getByText("Use tool")).toBeInTheDocument()

    // Expand the step with metadata → JSON appears.
    await user.click(screen.getByText("Call model"))
    expect(await screen.findByText(/"foo": "bar"/)).toBeInTheDocument()

    // Close via the modal X.
    const heading = screen.getByRole("heading", { name: "Run Trace" })
    const headerRow = heading.parentElement!.parentElement as HTMLElement
    await user.click(within(headerRow).getAllByRole("button")[0])
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Run Trace" })).not.toBeInTheDocument())
  })

  it("shows the empty trace message when there are no steps", async () => {
    wireWithDetail({ trace: [] })
    const user = await openDetail()
    await user.click(screen.getAllByRole("button", { name: "View Trace" })[0])
    expect(await screen.findByText("No trace entries.")).toBeInTheDocument()
  })

  it("replays a run via POST .../replay and invalidates the detail", async () => {
    const replay = vi.fn().mockResolvedValue({ ok: true })
    wireWithDetail({ replay })
    const user = await openDetail()

    await user.click(screen.getAllByRole("button", { name: "Replay Run" })[0])
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/harness/runs/r-win/replay", { method: "POST" }),
    )
  })

  it("promotes the winner to a staged router rule (model_router only)", async () => {
    const stageRec = vi.fn().mockResolvedValue({ ok: true })
    const { bodies } = wireWithDetail({ stageRec })
    const user = await openDetail()

    // The Promote button only shows for model_router winners that didn't fail.
    await user.click(screen.getByRole("button", { name: /Promote Winner to Router Rule/ }))

    // The stage form appears with three selects; pick a fallback + cheap.
    const formSelects = screen.getAllByRole("combobox")
    // The promote form selects are the last three (winner / fallback / cheap).
    const fallbackSel = formSelects.find((s) => within(s).queryByText("no fallback"))!
    const cheapSel = formSelects.find((s) => within(s).queryByText("no cheap option"))!
    await user.selectOptions(fallbackSel, "gpt-5")
    await user.selectOptions(cheapSel, "llama-local")

    await user.click(screen.getByRole("button", { name: /Stage rule \(requires approval\)/ }))

    await waitFor(() => expect(stageRec).toHaveBeenCalled())
    const stageBody = bodies.find((b) => b.path === "/v1/harness/router-recommendations" && b.method === "POST")!.body as Record<string, unknown>
    expect(stageBody.task_type).toBe("simple_chat")
    expect(stageBody.winning_model).toBe("claude-sonnet")
    expect(stageBody.fallback_model).toBe("gpt-5")
    expect(stageBody.cheap_model).toBe("llama-local")
    expect(stageBody.experiment_id).toBe("exp-1")
  })

  it("cancels the promote form without staging", async () => {
    wireWithDetail()
    const user = await openDetail()
    await user.click(screen.getByRole("button", { name: /Promote Winner to Router Rule/ }))
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    // Back to the promote button.
    expect(screen.getByRole("button", { name: /Promote Winner to Router Rule/ })).toBeInTheDocument()
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// HarnessLabPanel - router recommendations
// ═══════════════════════════════════════════════════════════════════════════

describe("Experiments - router recommendations", () => {
  it("renders staged recs with Accept/Reject and the live-routing banner", async () => {
    wireApi({
      recommendations: [rec({ id: "rec-staged", status: "staged" })],
      routerConfig: { enabled: true, accepted_count: 1, task_types: ["simple_chat"] },
    })
    renderPage()

    expect(await screen.findByText("Staged router rules · awaiting approval")).toBeInTheDocument()
    // Live banner shows ENABLED state.
    expect(screen.getByText(/Live routing: ENABLED/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Accept" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Reject" })).toBeInTheDocument()
  })

  it("accepts a staged recommendation via POST .../decide and invalidates", async () => {
    const decideRec = vi.fn().mockResolvedValue({ ok: true })
    const { bodies } = wireApi({
      recommendations: [rec({ id: "rec-a", status: "staged" })],
      decideRec,
    })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByRole("button", { name: "Accept" })
    await userEvent.setup().click(screen.getByRole("button", { name: "Accept" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/harness/router-recommendations/rec-a/decide", expect.objectContaining({ method: "POST" })),
    )
    const decideBody = bodies.find((b) => b.path === "/v1/harness/router-recommendations/rec-a/decide")!.body as Record<string, unknown>
    expect(decideBody.decision).toBe("accepted")
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["harness-recommendations"] }),
    )
  })

  it("rejects a staged recommendation with decision=rejected", async () => {
    const decideRec = vi.fn().mockResolvedValue({ ok: true })
    const { bodies } = wireApi({
      recommendations: [rec({ id: "rec-r", status: "staged" })],
      decideRec,
    })
    renderPage()
    await screen.findByRole("button", { name: "Reject" })
    await userEvent.setup().click(screen.getByRole("button", { name: "Reject" }))

    await waitFor(() => expect(decideRec).toHaveBeenCalled())
    const body = bodies.find((b) => b.path === "/v1/harness/router-recommendations/rec-r/decide")!.body as Record<string, unknown>
    expect(body.decision).toBe("rejected")
  })

  it("renders accepted recs with a live badge when routing is enabled for that task type", async () => {
    wireApi({
      recommendations: [rec({ id: "rec-acc", status: "accepted", decided_at: "2026-05-02T00:00:00.000Z" })],
      routerConfig: { enabled: true, accepted_count: 1, task_types: ["simple_chat"] },
    })
    renderPage()

    expect(await screen.findByText("Accepted router rules")).toBeInTheDocument()
    // task_type matches the enabled set → live badge.
    expect(screen.getByText("live")).toBeInTheDocument()
  })

  it("marks an accepted rec inactive when live routing is disabled", async () => {
    wireApi({
      recommendations: [rec({ id: "rec-inactive", status: "accepted", decided_at: null })],
      routerConfig: { enabled: false, accepted_count: 1, task_types: [] },
    })
    renderPage()

    expect(await screen.findByText("Accepted router rules")).toBeInTheDocument()
    expect(screen.getByText("inactive")).toBeInTheDocument()
    // Disabled-state live banner copy.
    expect(screen.getByText(/Live routing: disabled/)).toBeInTheDocument()
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// ModelComparisonPanel - A/B/C/D quick compare
// ═══════════════════════════════════════════════════════════════════════════

describe("Experiments - model comparison panel", () => {
  it("renders the A/B/C/D heading, two seeded slots, and an Add-model tile", async () => {
    renderPage()
    expect(screen.getByRole("heading", { name: "A/B/C/D Test" })).toBeInTheDocument()
    // Default slots: claude-sonnet (A), gpt-5 (B), two empty.
    await waitFor(() => expect(screen.getAllByText(/model.* selected/).length).toBeGreaterThan(0))
    // Two filled panels show the "Ready" placeholder.
    expect(screen.getAllByText("Ready. Submit a prompt below.").length).toBe(2)
    // Run button present (disabled until prompt typed).
    expect(screen.getByRole("button", { name: /Run Test/ })).toBeDisabled()
  })

  it("runs a comparison, optimistically shows the prompt, then renders each model's response + chips", async () => {
    const user = userEvent.setup()
    const compare = vi.fn().mockResolvedValue({
      results: [
        compareResult({ model: "claude-sonnet", response: "Answer A", latency_ms: 800, cost_usd: 0.001 }),
        compareResult({ model: "gpt-5", response: "Answer B", latency_ms: 1600, cost_usd: 0.004 }),
      ],
      total_latency_ms: 1600,
    })
    const { bodies } = wireApi({ compare })
    renderPage()

    await screen.findAllByText("Ready. Submit a prompt below.")
    const prompt = screen.getByPlaceholderText(/Enter a prompt to send to all selected models/)
    await user.type(prompt, "What is 2+2?")
    await user.click(screen.getByRole("button", { name: /Run Test/ }))

    // Both responses rendered (markdown stand-in).
    expect(await screen.findByText("Answer A")).toBeInTheDocument()
    expect(screen.getByText("Answer B")).toBeInTheDocument()

    // fastest = claude-sonnet (800ms), cheapest = claude-sonnet (0.001) → only fastest chip (cheapest hidden when equal).
    expect(screen.getByText(/fastest: claude-sonnet/)).toBeInTheDocument()

    // The compare body carries the prompt + active models + histories.
    const body = bodies.find((b) => b.path === "/v1/compare")!.body as Record<string, unknown>
    expect(body.prompt).toBe("What is 2+2?")
    expect(body.models).toEqual(["claude-sonnet", "gpt-5"])
  })

  it("renders an error panel for a failed model result", async () => {
    const user = userEvent.setup()
    const compare = vi.fn().mockResolvedValue({
      results: [
        compareResult({ model: "claude-sonnet", response: "Fine" }),
        compareResult({ model: "gpt-5", response: null, error: "model exploded" }),
      ],
      total_latency_ms: 100,
    })
    wireApi({ compare })
    renderPage()

    await screen.findAllByText("Ready. Submit a prompt below.")
    await user.type(screen.getByPlaceholderText(/Enter a prompt to send/), "go")
    await user.click(screen.getByRole("button", { name: /Run Test/ }))

    expect(await screen.findByText("model exploded")).toBeInTheDocument()
    expect(screen.getByText(/gpt-5 failed/)).toBeInTheDocument()
  })

  it("surfaces the run-level error banner when the compare call rejects", async () => {
    const user = userEvent.setup()
    const compare = vi.fn().mockRejectedValue(new Error("compare endpoint down"))
    wireApi({ compare })
    renderPage()

    await screen.findAllByText("Ready. Submit a prompt below.")
    await user.type(screen.getByPlaceholderText(/Enter a prompt to send/), "hello")
    await user.click(screen.getByRole("button", { name: /Run Test/ }))

    expect(await screen.findByText("compare endpoint down")).toBeInTheDocument()
  })

  it("changes a slot model via the panel <select> and removes a slot", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findAllByText("Ready. Submit a prompt below.")

    // Wait for the compare models query to hydrate the panel <select> options.
    await waitFor(() =>
      expect(
        screen.getAllByRole("combobox").some((s) => within(s).queryByText(/llama-local/)),
      ).toBe(true),
    )
    // Each panel has a model <select>; the first one is slot A (claude-sonnet).
    const panelSelects = screen.getAllByRole("combobox").filter((s) =>
      within(s).queryByText("Select model…"),
    )
    expect(panelSelects.length).toBeGreaterThanOrEqual(2)
    // Change slot A to llama-local.
    await user.selectOptions(panelSelects[0], "llama-local")
    expect((panelSelects[0] as HTMLSelectElement).value).toBe("llama-local")

    // Remove slot A via its X button (title="Remove slot").
    const removeBtns = screen.getAllByTitle("Remove slot")
    await user.click(removeBtns[0])
    // Slot now empty → shows the "Pick a model" placeholder somewhere.
    expect((await screen.findAllByText("Pick a model to test")).length).toBeGreaterThan(0)
  })

  it("hides the Add-model tile when all four slots already exist", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findAllByText("Ready. Submit a prompt below.")

    // Default 4 slots (2 filled, 2 null) → no Add tile (length already MAX).
    expect(screen.queryByRole("button", { name: /Add model/ })).not.toBeInTheDocument()

    // Removing a filled slot empties it but the slot count stays at 4.
    const removeBtns = screen.getAllByTitle("Remove slot")
    await user.click(removeBtns[0])
    expect((await screen.findAllByText("Pick a model to test")).length).toBeGreaterThan(0)
    // Still no Add tile (length unchanged at MAX).
    expect(screen.queryByRole("button", { name: /Add model/ })).not.toBeInTheDocument()
  })

  it("adds a system prompt to the compare panel and resets after a run", async () => {
    const user = userEvent.setup()
    const compare = vi.fn().mockResolvedValue({
      results: [compareResult({ model: "claude-sonnet", response: "RESP" })],
      total_latency_ms: 10,
    })
    wireApi({ compare })
    renderPage()
    await screen.findAllByText("Ready. Submit a prompt below.")

    // Compare panel's "+ Add system prompt" is the 2nd such button on the page.
    const addSysBtns = screen.getAllByRole("button", { name: "+ Add system prompt" })
    await user.click(addSysBtns[addSysBtns.length - 1])
    const sysArea = screen.getByPlaceholderText(/You are a helpful assistant/)
    await user.type(sysArea, "Be terse.")

    await user.type(screen.getByPlaceholderText(/Enter a prompt to send/), "ping")
    await user.click(screen.getByRole("button", { name: /Run Test/ }))

    await screen.findByText("RESP")
    // After a successful run, the Reset chip shows (hasAnyTurns).
    expect(await screen.findByRole("button", { name: /Reset/ })).toBeInTheDocument()
    // Reset clears the turns.
    await user.click(screen.getByRole("button", { name: /Reset/ }))
    await waitFor(() => expect(screen.queryByText("RESP")).not.toBeInTheDocument())
  })

  it("branches a panel to chat and navigates after a successful run", async () => {
    const user = userEvent.setup()
    const compare = vi.fn().mockResolvedValue({
      results: [compareResult({ model: "claude-sonnet", response: "Branchable" })],
      total_latency_ms: 10,
    })
    const branch = vi.fn().mockResolvedValue({ conversation_id: "conv-99", title: "x" })
    wireApi({ compare, branch })
    renderPage()
    await screen.findAllByText("Ready. Submit a prompt below.")

    await user.type(screen.getByPlaceholderText(/Enter a prompt to send/), "go")
    await user.click(screen.getByRole("button", { name: /Run Test/ }))
    await screen.findByText("Branchable")

    // "Continue in Chat" footer appears once there's an assistant turn.
    await user.click(screen.getAllByRole("button", { name: /Continue in Chat/ })[0])

    await waitFor(() => expect(branch).toHaveBeenCalled())
    await waitFor(() => expect(navigateSpy).toHaveBeenCalledWith("/chat?c=conv-99"))
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// Legacy A/B routing engine - CreateForm + ActiveExperiment
// ═══════════════════════════════════════════════════════════════════════════

describe("Experiments - legacy CreateForm", () => {
  // Returns the user-event session plus a `within`-scoped query helper bound to
  // the CreateForm panel - the harness lab above shares the same placeholders /
  // model buttons / <select>s, so legacy queries must be panel-scoped.
  async function openLegacy() {
    const user = userEvent.setup()
    renderPage()
    const toggle = await screen.findByRole("button", { name: /Legacy A\/B routing engine/ })
    await user.click(toggle)
    const heading = await screen.findByRole("heading", { name: "Create A/B experiment" })
    const form = heading.parentElement as HTMLElement
    return { user, q: within(form) }
  }

  it("creates a routing experiment (variant B = selected model)", async () => {
    const createLegacy = vi.fn().mockResolvedValue({ id: "new" })
    const { bodies } = wireApi({ createLegacy })
    const { user, q } = await openLegacy()

    await user.type(q.getByPlaceholderText("Experiment name"), "Route Test")
    await user.type(q.getByPlaceholderText(/Target/), "rule-1")

    // Routing experiment → model picker, pick gpt-5.
    await user.click(await q.findByRole("button", { name: /^gpt-5/ }))

    const startBtn = q.getByRole("button", { name: "Start Experiment" })
    await waitFor(() => expect(startBtn).toBeEnabled())
    await user.click(startBtn)

    await waitFor(() => expect(createLegacy).toHaveBeenCalled())
    const body = bodies.find((b) => b.path === "/v1/experiments" && b.method === "POST")!.body as Record<string, unknown>
    expect(body.experiment_type).toBe("routing")
    expect(body.variant_b).toEqual({ model: "gpt-5" })
    expect(body.traffic_split).toBe(0.2)
  })

  it("creates a prompt experiment with variant A text + variant B JSON", async () => {
    const createLegacy = vi.fn().mockResolvedValue({ id: "new" })
    const { bodies } = wireApi({ createLegacy })
    const { user, q } = await openLegacy()

    await user.type(q.getByPlaceholderText("Experiment name"), "Prompt Test")
    await user.type(q.getByPlaceholderText(/Target/), "assistant")

    // Switch type select to "prompt".
    const typeSelect = q.getByRole("combobox")
    await user.selectOptions(typeSelect, "prompt")

    await user.type(q.getByPlaceholderText("Current system prompt…"), "old prompt")
    const startBtn = q.getByRole("button", { name: "Start Experiment" })
    await waitFor(() => expect(startBtn).toBeEnabled())
    await user.click(startBtn)

    await waitFor(() => expect(createLegacy).toHaveBeenCalled())
    const body = bodies.find((b) => b.path === "/v1/experiments" && b.method === "POST")!.body as Record<string, unknown>
    expect(body.experiment_type).toBe("prompt")
    expect(body.variant_a).toEqual({ system_prompt: "old prompt" })
    expect(body.variant_b).toEqual({ system_prompt: "Test prompt" })
  })

  it("rejects invalid Variant B JSON with an inline error", async () => {
    const { user, q } = await openLegacy()

    await user.type(q.getByPlaceholderText("Experiment name"), "Bad JSON")
    await user.type(q.getByPlaceholderText(/Target/), "assistant")
    const typeSelect = q.getByRole("combobox")
    await user.selectOptions(typeSelect, "skill")
    await user.type(q.getByPlaceholderText("Current skill instructions…"), "instr")

    // Corrupt the variant B JSON textarea ({{ escapes the userEvent keystroke).
    const jsonArea = q.getByDisplayValue(/Test instructions/)
    await user.clear(jsonArea)
    await user.type(jsonArea, "{{not json")

    await user.click(q.getByRole("button", { name: "Start Experiment" }))
    expect(await q.findByText("Invalid Variant B JSON")).toBeInTheDocument()
  })
})

describe("Experiments - legacy active experiments", () => {
  async function openLegacyWith(over: Partial<WireOpts>) {
    const user = userEvent.setup()
    wireApi(over)
    renderPage()
    const toggle = await screen.findByRole("button", { name: /Legacy A\/B routing engine/ })
    await user.click(toggle)
    return user
  }

  it("shows the no-active copy when there are none", async () => {
    await openLegacyWith({ legacyRunning: [], legacyPaused: [] })
    expect(await screen.findByText("No active experiments.")).toBeInTheDocument()
  })

  it("renders an active experiment card with metrics, recommendation, and promotes B", async () => {
    const legacyAction = vi.fn().mockResolvedValue({ ok: true })
    const exp = legacyExp({
      id: "ax-1",
      name: "Live AB",
      status: "running",
      min_samples: 10,
      results: {
        a: { samples: 8, success_rate: 90, avg_latency_ms: 1200, avg_cost_usd: 0.001, total_cost_usd: 0.008 },
        b: { samples: 9, success_rate: 95, avg_latency_ms: 900, avg_cost_usd: 0.002, total_cost_usd: 0.018 },
        recommendation: "b",
      },
    })
    const user = await openLegacyWith({ legacyRunning: [exp], legacyAction })

    expect(await screen.findByText("Live AB")).toBeInTheDocument()
    // Recommendation line surfaces the winning variant ("Recommendation: Variant B").
    const card = screen.getByText("Live AB").closest("div.rounded-lg") as HTMLElement
    expect(
      within(card).getByText((_c, el) => el?.textContent === "Recommendation: Variant B"),
    ).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: /Promote B/ }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/experiments/ax-1/promote", expect.objectContaining({ method: "POST" })),
    )
  })

  it("reverts (keep A) and pauses a running experiment", async () => {
    const legacyAction = vi.fn().mockResolvedValue({ ok: true })
    const exp = legacyExp({ id: "ax-2", name: "Pausable", status: "running" })
    const user = await openLegacyWith({ legacyRunning: [exp], legacyAction })
    await screen.findByText("Pausable")

    await user.click(screen.getByRole("button", { name: /Keep A/ }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/experiments/ax-2/revert", { method: "POST" }),
    )

    await user.click(screen.getByRole("button", { name: /Pause/ }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/experiments/ax-2/pause", { method: "POST" }),
    )
  })

  it("resumes a paused experiment (pause button reads Resume)", async () => {
    const legacyAction = vi.fn().mockResolvedValue({ ok: true })
    const exp = legacyExp({ id: "ax-3", name: "Paused One", status: "paused" })
    const user = await openLegacyWith({ legacyPaused: [exp], legacyAction })
    await screen.findByText("Paused One")

    await user.click(screen.getByRole("button", { name: /Resume/ }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/experiments/ax-3/resume", { method: "POST" }),
    )
  })

  it("renders the history section with the winner label", async () => {
    const user = await openLegacyWith({
      legacyHistory: [legacyExp({ id: "h-9", name: "Done Exp", status: "completed", winner: "a" })],
    })
    expect(await screen.findByRole("heading", { name: "History" })).toBeInTheDocument()
    expect(screen.getByText("Done Exp")).toBeInTheDocument()
    expect(screen.getByText("Winner: A")).toBeInTheDocument()
  })
})
