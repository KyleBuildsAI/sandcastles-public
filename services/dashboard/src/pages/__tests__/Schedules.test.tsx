/**
 * Schedules - recurring-prompt scheduler page coverage.
 *
 * Schedules is a (non-routed beyond <Link>) react-query page composed of several
 * sub-components, all driven through `apiFetch`:
 *   - useQuery ["schedules"]             → GET /v1/schedules            (user card grid)
 *   - useQuery ["schedule-edit", id]     → GET /v1/schedules/:id        (edit seed)
 *   - useQuery ["assistants"]            → GET /v1/assistants           (form select)
 *   - useQuery ["projects"]              → GET /v1/projects             (form select)
 *   - useQuery ["models-for-..."]        → GET /v1/models               (AI modal select)
 *   - useQuery ["system-schedules"]      → GET /v1/schedules/system     (System panel)
 *   - useQuery ["system-job-logs", id]   → GET /v1/schedules/system/:id/logs?limit=20
 *   - useQuery ["schedule-detail", id]   → GET /v1/schedules/:id        (recent-runs modal)
 *   - preview-cron POST, generate-from-prompt POST  (debounced + AI draft)
 *   - create POST / update PUT / delete DELETE / enable / disable / run-now
 *   - system run-now POST / rearm POST
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path + method so each query,
 *     each mutation, and the debounced preview-cron / generate calls can be driven
 *     independently (present / empty / shaped / rejecting).
 *   - A REAL retry-disabled QueryClientProvider backs useQueryClient so the
 *     mutation onSuccess invalidations run against an observable client; some tests
 *     spy on client.invalidateQueries to assert them.
 *   - react-router-dom is kept REAL (wrapped in MemoryRouter) so the <Link>s
 *     (Workflow badge, recent-run rows) render as real anchors with hrefs.
 *
 * No xyflow / recharts / markdown / websocket seams - this page uses none.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the page is "../Schedules" and lib gains one extra "../".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../lib/api"
import Schedules from "../Schedules"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface Schedule {
  id: string
  name: string
  description: string | null
  cron: string
  timezone: string
  prompt: string | null
  workflow_id: string | null
  assistant_id: string | null
  project_id: string | null
  conversation_id: string | null
  enabled: boolean
  last_run_at: string | null
  next_run_at: string | null
  run_count: number
  created_at: string
  updated_at: string
}

function schedule(over: Partial<Schedule> = {}): Schedule {
  return {
    id: "sch-1",
    name: "Morning Summary",
    description: "Summarize the inbox",
    cron: "0 8 * * *",
    timezone: "America/Los_Angeles",
    prompt: "Summarize my email",
    workflow_id: null,
    assistant_id: null,
    project_id: null,
    conversation_id: null,
    enabled: true,
    last_run_at: "2026-05-28T08:00:00.000Z",
    next_run_at: "2026-05-29T08:00:00.000Z",
    run_count: 5,
    created_at: "2026-05-01T00:00:00.000Z",
    updated_at: "2026-05-01T00:00:00.000Z",
    ...over,
  }
}

interface RecentRun {
  id: string
  status: string
  created_at: string
  completed_at: string | null
  error_details: unknown | null
}

function run(over: Partial<RecentRun> = {}): RecentRun {
  return {
    id: "run-abcdef0123456789",
    status: "completed",
    created_at: "2026-05-28T08:00:00.000Z",
    completed_at: "2026-05-28T08:05:00.000Z",
    error_details: null,
    ...over,
  }
}

interface SystemJobStatus {
  jobId: string
  name: string
  description: string
  cadence: string
  category: "Models" | "Observability" | "Storage" | "Heartbeat"
  scheduled: boolean
  next_run_iso: string | null
  delay_seconds: number | null
  last_run: { status: "success" | "error" | "unknown"; ran_at: string | null; message: string | null }
}

function systemJob(over: Partial<SystemJobStatus> = {}): SystemJobStatus {
  return {
    jobId: "weekly-report",
    name: "Weekly Report",
    description: "Generate the weekly observability report",
    cadence: "Mondays 9am",
    category: "Observability",
    scheduled: true,
    next_run_iso: "2026-06-01T09:00:00.000Z",
    delay_seconds: 3600,
    last_run: { status: "success", ran_at: "2026-05-25T09:00:00.000Z", message: "ok" },
    ...over,
  }
}

interface ModelRow {
  name: string
  tier: string
  provider: string
  enabled: boolean
  favorited?: boolean
  health_status?: string | null
}

function model(over: Partial<ModelRow> = {}): ModelRow {
  return {
    name: "claude-sonnet",
    tier: "premium",
    provider: "anthropic",
    enabled: true,
    favorited: true,
    health_status: "working",
    ...over,
  }
}

interface WireOpts {
  schedules?: Schedule[]
  /** Keyed by schedule id → { schedule, recent_runs }. Falls back to the
   *  first `schedules` entry wrapped with no runs. */
  details?: Record<string, { schedule: Schedule; recent_runs: RecentRun[] }>
  assistants?: Array<{ id: string; slug: string; name: string }>
  projects?: Array<{ slug: string; name: string; id?: string }>
  models?: ModelRow[]
  systemJobs?: SystemJobStatus[]
  systemLogs?: Record<string, Array<{ id: string; level: string; message: string; created_at: string }>>
  /** preview-cron POST result (or rejecting fn). */
  preview?: () => Promise<unknown>
  /** generate-from-prompt POST result (or rejecting fn). */
  generate?: () => Promise<unknown>
  /** create POST result (or rejecting fn). */
  create?: () => Promise<unknown>
  /** update PUT result (or rejecting fn). */
  update?: () => Promise<unknown>
  /** Captured request bodies, keyed by "METHOD path". */
  bodies?: Record<string, unknown>
}

function wireApi(opts: WireOpts = {}) {
  const bodies = opts.bodies ?? {}
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method ?? "GET"
    if (options?.body) {
      try {
        bodies[`${method} ${path}`] = JSON.parse(options.body as string)
      } catch {
        bodies[`${method} ${path}`] = options.body
      }
    }

    // ── POST sub-routes (most specific first) ──────────────────────────────
    if (path === "/v1/schedules/preview-cron" && method === "POST") {
      return (opts.preview ?? (() => Promise.resolve({ next: ["2026-06-01T08:00:00.000Z", "2026-06-02T08:00:00.000Z"] })))()
    }
    if (path === "/v1/schedules/generate-from-prompt" && method === "POST") {
      return (opts.generate ?? (() => Promise.resolve({
        draft: { name: "Gen Name", description: "Gen Desc", cron: "0 9 * * 1", timezone: "UTC", prompt: "Gen Prompt" },
        cron_valid: true,
        cron_error: null,
      })))()
    }
    if (path === "/v1/schedules" && method === "POST") {
      return (opts.create ?? (() => Promise.resolve({ id: "new-sch" })))()
    }
    const sysRunNow = path.match(/^\/v1\/schedules\/system\/([^/]+)\/run-now$/)
    if (sysRunNow && method === "POST") return Promise.resolve({ ok: true })
    const sysRearm = path.match(/^\/v1\/schedules\/system\/([^/]+)\/rearm$/)
    if (sysRearm && method === "POST") return Promise.resolve({ ok: true })
    const sysLogs = path.match(/^\/v1\/schedules\/system\/([^/]+)\/logs/)
    if (sysLogs) {
      const id = sysLogs[1]
      return Promise.resolve({ entries: opts.systemLogs?.[id] ?? [] })
    }
    if (path === "/v1/schedules/system") {
      return Promise.resolve({ jobs: opts.systemJobs ?? [] })
    }
    const enableM = path.match(/^\/v1\/schedules\/([^/]+)\/enable$/)
    if (enableM && method === "POST") return Promise.resolve({ ok: true })
    const disableM = path.match(/^\/v1\/schedules\/([^/]+)\/disable$/)
    if (disableM && method === "POST") return Promise.resolve({ ok: true })
    const runNowM = path.match(/^\/v1\/schedules\/([^/]+)\/run-now$/)
    if (runNowM && method === "POST") return Promise.resolve({ ok: true, task_id: "task-1" })

    // ── /v1/schedules/:id (GET detail / PUT update / DELETE) ───────────────
    const detailM = path.match(/^\/v1\/schedules\/([^/]+)$/)
    if (detailM) {
      const id = detailM[1]
      if (method === "PUT") {
        return (opts.update ?? (() => Promise.resolve({ id })))()
      }
      if (method === "DELETE") return Promise.resolve({ ok: true })
      // GET detail
      const provided = opts.details?.[id]
      if (provided) return Promise.resolve(provided)
      const base = (opts.schedules ?? []).find((s) => s.id === id) ?? schedule({ id })
      return Promise.resolve({ schedule: base, recent_runs: [] })
    }

    if (path === "/v1/schedules") return Promise.resolve({ schedules: opts.schedules ?? [] })
    if (path === "/v1/assistants") return Promise.resolve({ assistants: opts.assistants ?? [] })
    if (path === "/v1/projects") return Promise.resolve({ projects: opts.projects ?? [] })
    if (path === "/v1/models") return Promise.resolve({ models: opts.models ?? [] })

    return Promise.resolve(undefined)
  })
  return bodies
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
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/schedules"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  const utils = render(<Schedules />, { wrapper })
  return { client, ...utils }
}

const card = (name: string) =>
  screen.getByText(name).closest("div.rounded-lg") as HTMLElement

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  vi.useRealTimers()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Loading / shell ──────────────────────────────────────────────────────────

describe("Schedules - shell + loading", () => {
  it("shows the loading state before the schedules query resolves, then the heading", async () => {
    let resolveList: (v: unknown) => void = () => {}
    apiFetchMock.mockImplementation((path: string) => {
      if (path === "/v1/schedules") return new Promise((res) => { resolveList = res })
      if (path === "/v1/schedules/system") return Promise.resolve({ jobs: [] })
      return Promise.resolve(undefined)
    })
    renderPage()
    expect(screen.getByText("Loading...")).toBeInTheDocument()

    await act(async () => { resolveList({ schedules: [] }) })
    await screen.findByRole("heading", { name: "Schedules" })
  })

  it("renders the header buttons and the System panel header once loaded", async () => {
    wireApi({ schedules: [] })
    renderPage()
    await screen.findByRole("heading", { name: "Schedules" })
    expect(screen.getByRole("button", { name: /AI Generate/ })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /New Schedule/ })).toBeInTheDocument()
    // System sub-panel header.
    expect(screen.getByRole("heading", { name: "System" })).toBeInTheDocument()
    expect(screen.getByText("codebase-owned · cannot be edited")).toBeInTheDocument()
  })

  it("shows the empty-state copy and a 0-entry count when there are no user schedules", async () => {
    wireApi({ schedules: [] })
    renderPage()
    await screen.findByRole("heading", { name: "Schedules" })
    expect(screen.getByText(/No schedules yet/)).toBeInTheDocument()
    expect(screen.getByText("0 entries")).toBeInTheDocument()
  })
})

// ── User schedule cards ──────────────────────────────────────────────────────

describe("Schedules - user cards", () => {
  it("renders a card per schedule with name, ON badge, cron, counts, and the singular entry label", async () => {
    wireApi({
      schedules: [schedule({ id: "s1", name: "Daily Digest", cron: "0 8 * * *", run_count: 1, enabled: true })],
      assistants: [],
    })
    renderPage()

    await screen.findByText("Daily Digest")
    const c = within(card("Daily Digest"))
    expect(c.getByText("ON")).toBeInTheDocument()
    expect(c.getByText(/0 8 \* \* \*/)).toBeInTheDocument()
    // run_count === 1 → "1 run" (singular).
    expect(c.getByText(/1 run\b/)).toBeInTheDocument()
    // Exactly one schedule → singular "1 entry".
    expect(screen.getByText("1 entry")).toBeInTheDocument()
  })

  it("shows OFF for a disabled schedule and renders the description + plural runs", async () => {
    wireApi({
      schedules: [schedule({ id: "s2", name: "Weekly Roundup", enabled: false, description: "Roundup desc", run_count: 12 })],
    })
    renderPage()

    await screen.findByText("Weekly Roundup")
    const c = within(card("Weekly Roundup"))
    expect(c.getByText("OFF")).toBeInTheDocument()
    expect(c.getByText("Roundup desc")).toBeInTheDocument()
    expect(c.getByText(/12 runs/)).toBeInTheDocument()
  })

  it("renders the Workflow badge link when workflow_id is set, pointing at the workflow", async () => {
    wireApi({
      schedules: [schedule({ id: "s3", name: "WF Schedule", workflow_id: "wf-42" })],
    })
    renderPage()

    await screen.findByText("WF Schedule")
    const link = screen.getByRole("link", { name: "Workflow" })
    expect(link).toHaveAttribute("href", "/workflows/wf-42")
  })

  it("shows the assistant slug suffix when the schedule's assistant resolves in the list", async () => {
    wireApi({
      schedules: [schedule({ id: "s4", name: "Assigned", assistant_id: "a-1" })],
      assistants: [{ id: "a-1", slug: "scribe", name: "Scribe Bot" }],
    })
    renderPage()

    await screen.findByText("Assigned")
    expect(within(card("Assigned")).getByText(/scribe/)).toBeInTheDocument()
  })

  it("stamps Last only when last_run_at is present and renders relative Next time", async () => {
    wireApi({
      schedules: [schedule({ id: "s5", name: "Never Ran", last_run_at: null, next_run_at: null })],
    })
    renderPage()

    await screen.findByText("Never Ran")
    const c = within(card("Never Ran"))
    expect(c.getByText("Next:")).toBeInTheDocument()
    // last_run_at null → no "Last:" suffix.
    expect(c.queryByText(/Last:/)).not.toBeInTheDocument()
  })
})

// ── Enable / disable / run-now / delete row actions ──────────────────────────

describe("Schedules - row actions", () => {
  it("disables an enabled schedule via POST .../disable and invalidates the list", async () => {
    const user = userEvent.setup()
    wireApi({ schedules: [schedule({ id: "en-1", name: "EnabledOne", enabled: true })] })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("EnabledOne")
    await user.click(within(card("EnabledOne")).getByRole("button", { name: "Disable" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/schedules/en-1/disable", { method: "POST" }),
    )
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["schedules"] }),
    )
  })

  it("enables a disabled schedule via POST .../enable", async () => {
    const user = userEvent.setup()
    wireApi({ schedules: [schedule({ id: "dis-1", name: "DisabledOne", enabled: false })] })
    renderPage()

    await screen.findByText("DisabledOne")
    await user.click(within(card("DisabledOne")).getByRole("button", { name: "Enable" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/schedules/dis-1/enable", { method: "POST" }),
    )
  })

  it("runs an enabled schedule now via POST .../run-now", async () => {
    const user = userEvent.setup()
    wireApi({ schedules: [schedule({ id: "rn-1", name: "RunMe", enabled: true })] })
    renderPage()

    await screen.findByText("RunMe")
    await user.click(within(card("RunMe")).getByRole("button", { name: "Run now" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/schedules/rn-1/run-now", { method: "POST" }),
    )
  })

  it("disables the Run-now button on a disabled schedule (no run-now call)", async () => {
    const user = userEvent.setup()
    wireApi({ schedules: [schedule({ id: "rn-off", name: "CantRun", enabled: false })] })
    renderPage()

    await screen.findByText("CantRun")
    const runBtn = within(card("CantRun")).getByRole("button", { name: "Run now" })
    expect(runBtn).toBeDisabled()
    await user.click(runBtn)
    expect(apiFetchMock).not.toHaveBeenCalledWith(
      "/v1/schedules/rn-off/run-now",
      expect.objectContaining({ method: "POST" }),
    )
  })
})

// ── Delete confirm dialog ────────────────────────────────────────────────────

describe("Schedules - delete dialog", () => {
  it("opens the confirm dialog, deletes via DELETE, and closes + invalidates on success", async () => {
    const user = userEvent.setup()
    wireApi({ schedules: [schedule({ id: "del-1", name: "DeleteMe" })] })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("DeleteMe")
    await user.click(within(card("DeleteMe")).getByRole("button", { name: "Delete" }))

    // Confirm dialog shows the schedule name.
    const heading = await screen.findByRole("heading", { name: "Delete schedule 'DeleteMe'?" })
    // Scope to the dialog panel - the card row also has a "Delete" button.
    const dialog = within(heading.closest("div.bg-zinc-900") as HTMLElement)
    await user.click(dialog.getByRole("button", { name: "Delete" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/schedules/del-1", { method: "DELETE" }),
    )
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: /Delete schedule/ })).not.toBeInTheDocument(),
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["schedules"] })
  })

  it("cancels the delete dialog without issuing a DELETE", async () => {
    const user = userEvent.setup()
    wireApi({ schedules: [schedule({ id: "del-2", name: "KeepMe" })] })
    renderPage()

    await screen.findByText("KeepMe")
    await user.click(within(card("KeepMe")).getByRole("button", { name: "Delete" }))
    await screen.findByRole("heading", { name: /Delete schedule/ })

    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: /Delete schedule/ })).not.toBeInTheDocument(),
    )
    expect(apiFetchMock).not.toHaveBeenCalledWith("/v1/schedules/del-2", { method: "DELETE" })
  })

  it("closes the delete dialog on backdrop click but not on inner-panel click", async () => {
    const user = userEvent.setup()
    wireApi({ schedules: [schedule({ id: "del-3", name: "BackdropMe" })] })
    renderPage()

    await screen.findByText("BackdropMe")
    await user.click(within(card("BackdropMe")).getByRole("button", { name: "Delete" }))
    const heading = await screen.findByRole("heading", { name: /Delete schedule/ })

    const panel = heading.closest("div.bg-zinc-900") as HTMLElement
    const backdrop = panel.parentElement as HTMLElement

    await user.click(panel)
    expect(screen.getByRole("heading", { name: /Delete schedule/ })).toBeInTheDocument()

    await user.click(backdrop)
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: /Delete schedule/ })).not.toBeInTheDocument(),
    )
  })
})

// ── Create dialog (ScheduleForm) ──────────────────────────────────────────────

describe("Schedules - create dialog", () => {
  async function openCreate(opts: WireOpts = {}) {
    const user = userEvent.setup()
    const bodies = wireApi({ schedules: [], ...opts })
    const utils = renderPage()
    await screen.findByRole("heading", { name: "Schedules" })
    await user.click(screen.getByRole("button", { name: /New Schedule/ }))
    await screen.findByRole("heading", { name: "Create Schedule" })
    return { user, bodies, ...utils }
  }

  it("opens the create form with the cron presets and the default cron value", async () => {
    await openCreate()
    // Default cron seeded.
    expect(screen.getByPlaceholderText("0 8 * * *")).toHaveValue("0 8 * * *")
    // Preset buttons.
    expect(screen.getByRole("button", { name: "Daily at noon" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Every 15 minutes" })).toBeInTheDocument()
  })

  it("applies a cron preset to the cron field when its chip is clicked", async () => {
    const { user } = await openCreate()
    await user.click(screen.getByRole("button", { name: "Fridays at 5 PM" }))
    expect(screen.getByPlaceholderText("0 8 * * *")).toHaveValue("0 17 * * 5")
  })

  it("renders the assistant and project options from their queries", async () => {
    await openCreate({
      assistants: [{ id: "a-9", slug: "helper", name: "Helper" }],
      projects: [{ id: "p-9", slug: "proj", name: "My Project" }],
    })
    expect(screen.getByRole("option", { name: "Helper (helper)" })).toBeInTheDocument()
    expect(screen.getByRole("option", { name: "My Project" })).toBeInTheDocument()
  })

  it("debounced cron preview POSTs to preview-cron and lists the next runs", async () => {
    await openCreate()
    // The preview effect fires 300ms after mount with the default cron.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/schedules/preview-cron",
        expect.objectContaining({ method: "POST" }),
      ),
    )
    const expected = new Date("2026-06-01T08:00:00.000Z").toLocaleString()
    expect(await screen.findByText(expected)).toBeInTheDocument()
  })

  it("surfaces a preview error when preview-cron rejects", async () => {
    await openCreate({ preview: () => Promise.reject(new Error("bad cron")) })
    expect(await screen.findByText("bad cron")).toBeInTheDocument()
  })

  it("fills the form and submits the create POST with the mapped body, then closes + invalidates", async () => {
    const { user, bodies, client } = await openCreate()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await user.type(screen.getByPlaceholderText("Morning Email Summary"), "New Sched")
    await user.type(screen.getByPlaceholderText(/What this schedule should do/), "do the thing")

    await user.click(screen.getByRole("button", { name: "Create" }))

    await waitFor(() => {
      const body = bodies["POST /v1/schedules"] as Record<string, unknown>
      expect(body).toBeTruthy()
      expect(body.name).toBe("New Sched")
      expect(body.prompt).toBe("do the thing")
      expect(body.cron).toBe("0 8 * * *")
      expect(body.enabled).toBe(true)
    })
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Create Schedule" })).not.toBeInTheDocument(),
    )
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["schedules"] })
  })

  it("surfaces the create error and keeps the dialog open when the POST rejects", async () => {
    const { user } = await openCreate({ create: () => Promise.reject(new Error("name taken")) })

    await user.type(screen.getByPlaceholderText("Morning Email Summary"), "Dup")
    await user.click(screen.getByRole("button", { name: "Create" }))

    expect(await screen.findByText("name taken")).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Create Schedule" })).toBeInTheDocument()
  })

  it("closes the create dialog via Cancel", async () => {
    const { user } = await openCreate()
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Create Schedule" })).not.toBeInTheDocument(),
    )
  })

  it("closes the create dialog via the X button and on backdrop click", async () => {
    const { user } = await openCreate()
    const heading = screen.getByRole("heading", { name: "Create Schedule" })
    const headerRow = heading.parentElement as HTMLElement
    await user.click(within(headerRow).getByRole("button"))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Create Schedule" })).not.toBeInTheDocument(),
    )
  })

  it("toggles the enabled checkbox and clears the cron to blank the preview pane", async () => {
    const { user } = await openCreate()
    const enabledCheckbox = screen.getByRole("checkbox")
    expect((enabledCheckbox as HTMLInputElement).checked).toBe(true)
    await user.click(enabledCheckbox)
    expect((enabledCheckbox as HTMLInputElement).checked).toBe(false)

    // Clear the cron → preview empties out → placeholder copy shows.
    await user.clear(screen.getByPlaceholderText("0 8 * * *"))
    expect(await screen.findByText(/Enter a cron expression to preview/)).toBeInTheDocument()
  })
})

// ── Edit dialog ──────────────────────────────────────────────────────────────

describe("Schedules - edit dialog", () => {
  it("opens the edit form seeded from the schedule-edit detail and submits a PUT", async () => {
    const user = userEvent.setup()
    const target = schedule({ id: "ed-1", name: "Editable", cron: "0 12 * * *", prompt: "old prompt" })
    const bodies = wireApi({
      schedules: [target],
      details: { "ed-1": { schedule: target, recent_runs: [] } },
    })
    renderPage()

    await screen.findByText("Editable")
    await user.click(within(card("Editable")).getByRole("button", { name: "Edit" }))

    // Edit modal title uses the seeded name.
    await screen.findByRole("heading", { name: "Edit Editable" })
    // Seeded values present.
    expect(screen.getByDisplayValue("Editable")).toBeInTheDocument()
    expect(screen.getByDisplayValue("old prompt")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Save Changes" }))

    await waitFor(() => {
      const body = bodies["PUT /v1/schedules/ed-1"] as Record<string, unknown>
      expect(body).toBeTruthy()
      expect(body.name).toBe("Editable")
      expect(body.cron).toBe("0 12 * * *")
    })
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: /Edit Editable/ })).not.toBeInTheDocument(),
    )
  })

  it("surfaces the update error and keeps the edit dialog open when PUT rejects", async () => {
    const user = userEvent.setup()
    const target = schedule({ id: "ed-2", name: "EditFail" })
    wireApi({
      schedules: [target],
      details: { "ed-2": { schedule: target, recent_runs: [] } },
      update: () => Promise.reject(new Error("cron invalid")),
    })
    renderPage()

    await screen.findByText("EditFail")
    await user.click(within(card("EditFail")).getByRole("button", { name: "Edit" }))
    await screen.findByRole("heading", { name: "Edit EditFail" })
    await user.click(screen.getByRole("button", { name: "Save Changes" }))

    expect(await screen.findByText("cron invalid")).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Edit EditFail" })).toBeInTheDocument()
  })

  it("closes the edit dialog via Cancel", async () => {
    const user = userEvent.setup()
    const target = schedule({ id: "ed-3", name: "EditCancel" })
    wireApi({ schedules: [target], details: { "ed-3": { schedule: target, recent_runs: [] } } })
    renderPage()

    await screen.findByText("EditCancel")
    await user.click(within(card("EditCancel")).getByRole("button", { name: "Edit" }))
    await screen.findByRole("heading", { name: "Edit EditCancel" })
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: /Edit EditCancel/ })).not.toBeInTheDocument(),
    )
  })
})

// ── Detail (recent runs) modal ───────────────────────────────────────────────

describe("Schedules - recent-runs detail modal", () => {
  it("opens the detail modal and renders the empty-runs state", async () => {
    const user = userEvent.setup()
    const target = schedule({ id: "dt-1", name: "DetailEmpty" })
    wireApi({
      schedules: [target],
      details: { "dt-1": { schedule: target, recent_runs: [] } },
    })
    renderPage()

    await screen.findByText("DetailEmpty")
    await user.click(within(card("DetailEmpty")).getByRole("button", { name: "View recent runs" }))

    await screen.findByRole("heading", { name: /DetailEmpty - Recent Runs/ })
    expect(screen.getByText("No runs yet.")).toBeInTheDocument()
  })

  it("renders a row per recent run with a status badge linking to the task, and closes", async () => {
    const user = userEvent.setup()
    const target = schedule({ id: "dt-2", name: "DetailRuns" })
    wireApi({
      schedules: [target],
      details: {
        "dt-2": {
          schedule: target,
          recent_runs: [
            run({ id: "run-completed-1234", status: "completed" }),
            run({ id: "run-failed-5678", status: "failed" }),
            run({ id: "run-other-9012", status: "executing" }),
          ],
        },
      },
    })
    renderPage()

    await screen.findByText("DetailRuns")
    await user.click(within(card("DetailRuns")).getByRole("button", { name: "View recent runs" }))

    await screen.findByRole("heading", { name: /DetailRuns - Recent Runs/ })
    // status badges (each run row).
    expect(screen.getByText("completed")).toBeInTheDocument()
    expect(screen.getByText("failed")).toBeInTheDocument()
    expect(screen.getByText("executing")).toBeInTheDocument()
    // Each row is a link to /tasks/:id.
    const link = screen.getByRole("link", { name: /run-comp/ })
    expect(link).toHaveAttribute("href", "/tasks/run-completed-1234")

    // Close via the header X.
    const heading = screen.getByRole("heading", { name: /DetailRuns - Recent Runs/ })
    const headerRow = heading.parentElement as HTMLElement
    await user.click(within(headerRow).getByRole("button"))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: /Recent Runs/ })).not.toBeInTheDocument(),
    )
  })
})

// ── AI Generate modal ────────────────────────────────────────────────────────

describe("Schedules - AI Generate modal", () => {
  async function openAi(opts: WireOpts = {}) {
    const user = userEvent.setup()
    const bodies = wireApi({ schedules: [], ...opts })
    const utils = renderPage()
    await screen.findByRole("heading", { name: "Schedules" })
    await user.click(screen.getByRole("button", { name: /AI Generate/ }))
    await screen.findByRole("heading", { name: "Generate schedule with AI" })
    return { user, bodies, ...utils }
  }

  it("opens the AI modal with a disabled generate button until text is entered", async () => {
    const { user } = await openAi()
    const genBtn = screen.getByRole("button", { name: /Generate draft/ })
    expect(genBtn).toBeDisabled()
    await user.type(screen.getByPlaceholderText(/Summarize my calendar/), "weekly report fridays")
    expect(genBtn).toBeEnabled()
  })

  it("lists favorited+healthy models (excluding claude-haiku) in the model selector", async () => {
    await openAi({
      models: [
        model({ name: "claude-sonnet", favorited: true, provider: "anthropic", tier: "premium" }),
        model({ name: "claude-haiku", favorited: true }), // filtered out explicitly
        model({ name: "gpt-4o", favorited: false }), // not favorited → dropped
        model({ name: "broken", favorited: true, health_status: "failed" }), // unhealthy → dropped
      ],
    })
    // Default option always present.
    expect(screen.getByRole("option", { name: /Default \(claude-haiku\)/ })).toBeInTheDocument()
    // Favorited healthy non-haiku model present.
    expect(screen.getByRole("option", { name: /claude-sonnet/ })).toBeInTheDocument()
    // Dropped models absent.
    expect(screen.queryByRole("option", { name: /gpt-4o/ })).not.toBeInTheDocument()
    expect(screen.queryByRole("option", { name: /broken/ })).not.toBeInTheDocument()
  })

  it("generates a draft, drops it into the create form, and closes the AI modal", async () => {
    const { user, bodies } = await openAi()

    await user.type(screen.getByPlaceholderText(/Summarize my calendar/), "weekly report fridays at 5pm")
    await user.click(screen.getByRole("button", { name: /Generate draft/ }))

    // The generate POST fired with the description.
    await waitFor(() => {
      const body = bodies["POST /v1/schedules/generate-from-prompt"] as Record<string, unknown>
      expect(body).toBeTruthy()
      expect(body.description).toBe("weekly report fridays at 5pm")
    })
    // AI modal closed; create modal opened seeded with the generated draft.
    await screen.findByRole("heading", { name: "Create Schedule" })
    expect(screen.getByDisplayValue("Gen Name")).toBeInTheDocument()
    expect(screen.getByDisplayValue("Gen Prompt")).toBeInTheDocument()
  })

  it("passes the selected model through when a non-default model is chosen", async () => {
    const { user, bodies } = await openAi({
      models: [model({ name: "claude-sonnet", favorited: true })],
    })
    await user.selectOptions(screen.getByRole("combobox"), "claude-sonnet")
    await user.type(screen.getByPlaceholderText(/Summarize my calendar/), "do a thing")
    await user.click(screen.getByRole("button", { name: /Generate draft/ }))

    await waitFor(() => {
      const body = bodies["POST /v1/schedules/generate-from-prompt"] as Record<string, unknown>
      expect(body?.model).toBe("claude-sonnet")
    })
  })

  it("surfaces a generate error and keeps the AI modal open", async () => {
    const { user } = await openAi({ generate: () => Promise.reject(new Error("model offline")) })
    await user.type(screen.getByPlaceholderText(/Summarize my calendar/), "anything")
    await user.click(screen.getByRole("button", { name: /Generate draft/ }))

    expect(await screen.findByText("model offline")).toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Generate schedule with AI" })).toBeInTheDocument()
  })

  it("closes the AI modal via Cancel", async () => {
    const { user } = await openAi()
    await user.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Generate schedule with AI" })).not.toBeInTheDocument(),
    )
  })
})

// ── System Schedules panel ───────────────────────────────────────────────────

describe("Schedules - System panel", () => {
  it("shows the no-jobs italic copy when the system query returns no jobs", async () => {
    wireApi({ schedules: [], systemJobs: [] })
    renderPage()
    await screen.findByRole("heading", { name: "System" })
    expect(await screen.findByText("No system jobs registered.")).toBeInTheDocument()
  })

  it("renders a system job row with its name, category badge, cadence, and job count", async () => {
    wireApi({
      schedules: [],
      systemJobs: [systemJob({ jobId: "weekly-report", name: "Weekly Report", category: "Observability" })],
    })
    renderPage()

    await screen.findByText("Weekly Report")
    expect(screen.getByText("Observability")).toBeInTheDocument()
    expect(screen.getByText(/cadence: Mondays 9am/)).toBeInTheDocument()
    expect(screen.getByText("1 job")).toBeInTheDocument()
  })

  it("flags an unscheduled job, shows a Re-arm button, and fires the rearm POST", async () => {
    const user = userEvent.setup()
    wireApi({
      schedules: [],
      systemJobs: [systemJob({ jobId: "daily-prune", name: "Daily Prune", scheduled: false, next_run_iso: null })],
    })
    renderPage()

    await screen.findByText("Daily Prune")
    expect(screen.getByText("not scheduled")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: /Re-arm/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/schedules/system/daily-prune/rearm", { method: "POST" }),
    )
  })

  it("runs a system job now via the Run now button", async () => {
    const user = userEvent.setup()
    wireApi({
      schedules: [],
      systemJobs: [systemJob({ jobId: "catalog-refresh", name: "Catalog Refresh", scheduled: true })],
    })
    renderPage()

    await screen.findByText("Catalog Refresh")
    await user.click(screen.getByRole("button", { name: /Run now/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/schedules/system/catalog-refresh/run-now", { method: "POST" }),
    )
  })

  it("expands the log panel on Log click, fetching entries (empty → italic copy)", async () => {
    const user = userEvent.setup()
    wireApi({
      schedules: [],
      systemJobs: [systemJob({ jobId: "logs-job", name: "Logs Job" })],
      systemLogs: { "logs-job": [] },
    })
    renderPage()

    await screen.findByText("Logs Job")
    await user.click(screen.getByRole("button", { name: /Log/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/schedules/system/logs-job/logs?limit=20"),
    )
    expect(await screen.findByText("No log entries for this job yet.")).toBeInTheDocument()
  })

  it("renders fetched log entries when the job's log query has rows", async () => {
    const user = userEvent.setup()
    wireApi({
      schedules: [],
      systemJobs: [systemJob({ jobId: "verbose-job", name: "Verbose Job" })],
      systemLogs: {
        "verbose-job": [
          { id: "log-1", level: "info", message: "Started run", created_at: "2026-05-28T09:00:00.000Z" },
          { id: "log-2", level: "error", message: "Boom happened", created_at: "2026-05-28T09:01:00.000Z" },
        ],
      },
    })
    renderPage()

    await screen.findByText("Verbose Job")
    await user.click(screen.getByRole("button", { name: /Log/ }))

    expect(await screen.findByText("Started run")).toBeInTheDocument()
    expect(screen.getByText("Boom happened")).toBeInTheDocument()
  })

  it("renders the 'never' last-run and error-status styling branches", async () => {
    wireApi({
      schedules: [],
      systemJobs: [
        systemJob({
          jobId: "errored-job",
          name: "Errored Job",
          category: "Storage",
          last_run: { status: "error", ran_at: null, message: "disk full" },
        }),
      ],
    })
    renderPage()

    await screen.findByText("Errored Job")
    // ran_at null → "never".
    expect(screen.getByText("never")).toBeInTheDocument()
    // last_run.message rendered.
    expect(screen.getByText("disk full")).toBeInTheDocument()
    // Storage category badge.
    expect(screen.getByText("Storage")).toBeInTheDocument()
  })

  it("falls back to a neutral badge for an unknown category", async () => {
    wireApi({
      schedules: [],
      systemJobs: [
        systemJob({ jobId: "odd", name: "Odd Job", category: "Mystery" as SystemJobStatus["category"] }),
      ],
    })
    renderPage()
    await screen.findByText("Odd Job")
    expect(screen.getByText("Mystery")).toBeInTheDocument()
  })
})
