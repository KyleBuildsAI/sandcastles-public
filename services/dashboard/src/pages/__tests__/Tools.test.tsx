/**
 * Tools - page coverage.
 *
 * The Tools page is a route component with two independent surfaces, both
 * fed exclusively through `apiFetch` from "../lib/api" (the page's only I/O
 * seam, which we mock and route by path):
 *
 *   1. A tools grid backed by the ["tools"] react-query. Each card has a
 *      Power toggle that fires the enable/disable mutation and invalidates
 *      the list. A "Show disabled" checkbox flips the client-side filter.
 *
 *   2. A code playground: a language <select>, a code <textarea>, and a Run
 *      button wired to the code_execute mutation. The result panel renders a
 *      success/error tone, a duration stamp, and the result|error body.
 *
 * The page does NOT touch react-router (no useParams/useNavigate/Link), so a
 * MemoryRouter is not strictly required - but per the page-component idiom we
 * still wrap renders in MemoryRouter + a fresh, retry-disabled
 * QueryClientProvider so the helper is robust to future router usage.
 *
 * Branch surface we drive:
 *   - tools query: pending (never-resolve), populated, empty list, error.
 *   - showDisabled filter: hides disabled tools by default, reveals them when
 *     checked, and applies the opacity-60 class to disabled cards.
 *   - toggle mutation: POSTs .../enable for a disabled tool and .../disable
 *     for an enabled one, then invalidates ["tools"] → refetch.
 *   - run mutation: disabled when code is blank; trims+guards empty code;
 *     POSTs the code_execute body; renders the success panel (result + ms)
 *     and the error panel (error tone + error text); the pending spinner
 *     state while in flight.
 *   - language select changes feed the next run payload.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 * Extensionless imports match the project convention; from src/pages/__tests__
 * the page is "../Tools" and the api module is "../../lib/api".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"

// ── apiFetch mock (the page's only module dependency) ───────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../lib/api"
import Tools from "../Tools"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface Tool {
  name: string
  description: string
  enabled: boolean
}

function tool(over: Partial<Tool> = {}): Tool {
  return {
    name: "web_search",
    description: "Search the public web",
    enabled: true,
    ...over,
  }
}

interface RunResult {
  success: boolean
  result: string
  error?: string
  duration_ms: number
}

/**
 * Route apiFetch by path/method:
 *   - GET  /v1/tools                              → { tools }
 *   - POST /v1/tools/:name/(enable|disable)       → {} (toggle)
 *   - POST /v1/tools/code_execute/execute         → run result
 * `opts.run` pins the execute outcome; `opts.toolsByCall` (optional) returns a
 * different tools list per GET so we can assert post-invalidation refetch.
 */
function wireApi(opts: {
  tools?: Tool[]
  toolsByCall?: Array<{ tools: Tool[] }>
  run?: RunResult | (() => Promise<RunResult>)
} = {}) {
  let toolsCall = 0
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = (options?.method ?? "GET").toUpperCase()
    if (path === "/v1/tools" && method === "GET") {
      if (opts.toolsByCall) {
        const next = opts.toolsByCall[Math.min(toolsCall, opts.toolsByCall.length - 1)]
        toolsCall += 1
        return Promise.resolve(next)
      }
      return Promise.resolve({ tools: opts.tools ?? [] })
    }
    if (path === "/v1/tools/code_execute/execute" && method === "POST") {
      const r = opts.run ?? { success: true, result: "ok", duration_ms: 5 }
      return typeof r === "function" ? r() : Promise.resolve(r)
    }
    // toggle enable/disable endpoints - resolve so onSuccess invalidate fires.
    return Promise.resolve({})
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
      <MemoryRouter initialEntries={["/tools"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  return { client, ...render(<Tools />, { wrapper }) }
}

// The code textarea is the only textbox on the page.
const codeArea = () => screen.getByRole("textbox") as HTMLTextAreaElement
const runButton = () => screen.getByRole("button", { name: /Run/ })
const showDisabledCheckbox = () => screen.getByRole("checkbox") as HTMLInputElement

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Static shell + tools query lifecycle ─────────────────────────────────────

describe("Tools - shell + tools query", () => {
  it("renders the heading, playground, and default code while the query is pending", () => {
    // A never-resolving tools fetch keeps the query pending; the rest of the
    // page (playground + heading) still renders synchronously.
    apiFetchMock.mockImplementation((path: string) => {
      if (path === "/v1/tools") return new Promise<never>(() => {})
      return Promise.resolve({})
    })
    renderPage()

    expect(screen.getByRole("heading", { name: "Tools" })).toBeInTheDocument()
    expect(screen.getByText("Code Playground")).toBeInTheDocument()
    expect(codeArea().value).toBe('print("Hello, SandCastles!")')
    // Show-disabled toggle defaults to unchecked.
    expect(showDisabledCheckbox().checked).toBe(false)
    // No tool cards while the list is still loading.
    expect(screen.queryByText("web_search")).not.toBeInTheDocument()
  })

  it("renders a card per enabled tool once the query resolves", async () => {
    wireApi({
      tools: [
        tool({ name: "web_search", description: "Search the public web", enabled: true }),
        tool({ name: "code_execute", description: "Run code", enabled: true }),
      ],
    })
    renderPage()

    expect(await screen.findByText("web_search")).toBeInTheDocument()
    expect(screen.getByText("code_execute")).toBeInTheDocument()
    expect(screen.getByText("Search the public web")).toBeInTheDocument()
    expect(screen.getByText("Run code")).toBeInTheDocument()
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/tools")
  })

  it("shows no cards for an empty tools list but keeps the playground", async () => {
    wireApi({ tools: [] })
    renderPage()

    // Wait for the query to settle, then assert there are no tool cards. The
    // playground heading remains.
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/tools"))
    expect(screen.getByText("Code Playground")).toBeInTheDocument()
    expect(screen.queryByText("web_search")).not.toBeInTheDocument()
  })

  it("renders the playground (no cards) when the tools query errors", async () => {
    apiFetchMock.mockImplementation((path: string) => {
      if (path === "/v1/tools") return Promise.reject(new Error("HTTP 500"))
      return Promise.resolve({})
    })
    renderPage()

    // data stays undefined → `tools` is [] → no cards, page still usable.
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/tools"))
    expect(screen.getByText("Code Playground")).toBeInTheDocument()
    expect(screen.queryByText("web_search")).not.toBeInTheDocument()
  })
})

// ── Show-disabled filter ─────────────────────────────────────────────────────

describe("Tools - show-disabled filter", () => {
  it("hides disabled tools by default and reveals them when 'Show disabled' is checked", async () => {
    const user = userEvent.setup()
    wireApi({
      tools: [
        tool({ name: "enabled_tool", enabled: true }),
        tool({ name: "disabled_tool", description: "Off by default", enabled: false }),
      ],
    })
    renderPage()

    // Default: only the enabled tool's card is shown.
    expect(await screen.findByText("enabled_tool")).toBeInTheDocument()
    expect(screen.queryByText("disabled_tool")).not.toBeInTheDocument()

    // Check the toggle → disabled tool appears with the opacity-60 dim class.
    await user.click(showDisabledCheckbox())
    expect(showDisabledCheckbox().checked).toBe(true)
    const disabledCard = (await screen.findByText("disabled_tool")).closest("div")
      ?.parentElement as HTMLElement
    expect(disabledCard.className).toContain("opacity-60")

    // Un-check → it disappears again.
    await user.click(showDisabledCheckbox())
    expect(screen.queryByText("disabled_tool")).not.toBeInTheDocument()
  })
})

// ── Toggle mutation (enable / disable) ───────────────────────────────────────

describe("Tools - enable/disable toggle", () => {
  it("POSTs the disable endpoint for an enabled tool and refetches the list", async () => {
    const user = userEvent.setup()
    wireApi({
      toolsByCall: [
        { tools: [tool({ name: "web_search", enabled: true })] },
        { tools: [tool({ name: "web_search", enabled: false })] },
      ],
    })
    renderPage()

    const card = (await screen.findByText("web_search")).closest("div")
      ?.parentElement as HTMLElement
    // Enabled tool → title "Disable".
    const toggleBtn = within(card).getByRole("button", { name: "Disable" })
    await user.click(toggleBtn)

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/tools/web_search/disable", {
        method: "POST",
      }),
    )
    // onSuccess invalidates ["tools"] → second GET fires.
    await waitFor(() =>
      expect(apiFetchMock.mock.calls.filter((c) => c[0] === "/v1/tools").length).toBeGreaterThan(1),
    )
  })

  it("POSTs the enable endpoint for a disabled tool", async () => {
    const user = userEvent.setup()
    wireApi({ tools: [tool({ name: "off_tool", enabled: false })] })
    renderPage()

    // Reveal disabled tools so the card with the enable toggle exists.
    await user.click(showDisabledCheckbox())
    const card = (await screen.findByText("off_tool")).closest("div")
      ?.parentElement as HTMLElement
    // Disabled tool → title "Enable".
    await user.click(within(card).getByRole("button", { name: "Enable" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/tools/off_tool/enable", {
        method: "POST",
      }),
    )
  })
})

// ── Code playground - run mutation ───────────────────────────────────────────

describe("Tools - code playground", () => {
  it("runs the default code and renders the success panel with result and duration", async () => {
    const user = userEvent.setup()
    wireApi({
      tools: [],
      run: { success: true, result: "Hello, SandCastles!", duration_ms: 42 },
    })
    renderPage()

    await user.click(runButton())

    // The execute mutation carries the assistant + input payload.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/tools/code_execute/execute", {
        method: "POST",
        body: JSON.stringify({
          input: { language: "python", code: 'print("Hello, SandCastles!")' },
          assistant: "coder",
        }),
      }),
    )

    // Success tone + result body + duration stamp.
    expect(await screen.findByText("Success")).toBeInTheDocument()
    expect(screen.getByText("Hello, SandCastles!")).toBeInTheDocument()
    expect(screen.getByText("42ms")).toBeInTheDocument()
  })

  it("renders the error panel (error tone + error text) on a failed run", async () => {
    const user = userEvent.setup()
    wireApi({
      tools: [],
      run: { success: false, result: "", error: "Traceback: boom", duration_ms: 9 },
    })
    renderPage()

    await user.click(runButton())

    expect(await screen.findByText("Error")).toBeInTheDocument()
    // result is empty → the panel falls back to rendering `error`.
    expect(screen.getByText("Traceback: boom")).toBeInTheDocument()
    expect(screen.getByText("9ms")).toBeInTheDocument()
  })

  it("uses the chosen language in the run payload after the select changes", async () => {
    const user = userEvent.setup()
    wireApi({ tools: [], run: { success: true, result: "done", duration_ms: 1 } })
    renderPage()

    await user.selectOptions(screen.getByRole("combobox"), "bash")
    await user.click(runButton())

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/tools/code_execute/execute", {
        method: "POST",
        body: JSON.stringify({
          input: { language: "bash", code: 'print("Hello, SandCastles!")' },
          assistant: "coder",
        }),
      }),
    )
  })

  it("sends edited code in the run payload", async () => {
    const user = userEvent.setup()
    wireApi({ tools: [], run: { success: true, result: "42", duration_ms: 2 } })
    renderPage()

    const area = codeArea()
    await user.clear(area)
    await user.type(area, "21+21")
    expect(area.value).toBe("21+21")

    await user.click(runButton())

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/tools/code_execute/execute", {
        method: "POST",
        body: JSON.stringify({
          input: { language: "python", code: "21+21" },
          assistant: "coder",
        }),
      }),
    )
  })

  it("disables the Run button and does not fire a request when the code is blank", async () => {
    const user = userEvent.setup()
    wireApi({ tools: [] })
    renderPage()

    const area = codeArea()
    await user.clear(area)
    expect(area.value).toBe("")

    // Empty code → button is disabled.
    expect(runButton()).toBeDisabled()
    await user.click(runButton())

    // No execute request was dispatched (only the tools GET ran).
    expect(
      apiFetchMock.mock.calls.some((c) => c[0] === "/v1/tools/code_execute/execute"),
    ).toBe(false)
  })

  it("shows the in-flight pending state and disables Run while the execute is running", async () => {
    const user = userEvent.setup()
    let resolveRun: (r: RunResult) => void = () => {}
    wireApi({
      tools: [],
      run: () => new Promise<RunResult>((resolve) => { resolveRun = resolve }),
    })
    renderPage()

    await user.click(runButton())

    // While pending: the button is disabled and shows the spinner (no panel yet).
    await waitFor(() => expect(runButton()).toBeDisabled())
    expect(screen.queryByText("Success")).not.toBeInTheDocument()

    // Resolve the in-flight run → success panel renders and the button re-enables.
    resolveRun({ success: true, result: "late", duration_ms: 3 })
    expect(await screen.findByText("Success")).toBeInTheDocument()
    expect(screen.getByText("late")).toBeInTheDocument()
    await waitFor(() => expect(runButton()).not.toBeDisabled())
  })
})
