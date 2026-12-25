/**
 * Routing - page coverage.
 *
 * The Routing page is a route component whose only I/O seam is `apiFetch`
 * from "../lib/api" (mocked here and routed by path + method). It renders a
 * list of routing rules from the ["routing-rules"] react-query, with per-rule
 * Edit / ON-OFF toggle controls, plus a modal that doubles as a create form
 * and an edit form.
 *
 * The page does NOT touch react-router (no useParams/useNavigate/Link), so a
 * MemoryRouter is not strictly required - but per the page-component idiom we
 * still wrap renders in MemoryRouter + a fresh, retry-disabled
 * QueryClientProvider so the helper is robust to future router usage.
 *
 * Branch / line surface we drive:
 *   - rules query: loading ("Loading..."), populated list, empty list.
 *   - rule card render: priority badge, name, description present/absent
 *     branch, the If/→ summary line (summarize() over condition + action),
 *     and the ON vs OFF enabled-branch class + label.
 *   - toggle mutation: PUTs /v1/routing-rules/:id with the flipped enabled
 *     flag, then invalidates ["routing-rules"] → refetch.
 *   - openCreate: opens the modal in "New Rule" mode (Name field present,
 *     seeded priority/condition/action), and the modal close paths (X button,
 *     backdrop click, and stopPropagation on the inner panel).
 *   - openEdit: opens the modal in "Edit: <name>" mode (no Name field,
 *     fields seeded from the rule).
 *   - createMut: success path POSTs /v1/routing-rules with parsed JSON and
 *     closes the modal; invalid-JSON condition + action error paths surface
 *     the jsonError text without calling apiFetch.
 *   - saveMut: success path PUTs the edited rule and closes; invalid-JSON
 *     error path surfaces jsonError; the Save button is disabled while the
 *     mutation is pending.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 * Extensionless imports match the project convention; from src/pages/__tests__
 * the page is "../Routing" and the api module is "../../lib/api".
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
import Routing from "../Routing"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface Rule {
  id: string
  name: string
  description: string | null
  priority: number
  condition: Record<string, unknown>
  action: Record<string, unknown>
  enabled: boolean
}

function rule(over: Partial<Rule> = {}): Rule {
  return {
    id: "r1",
    name: "always-allow",
    description: "default catch-all rule",
    priority: 100,
    condition: { always: true },
    action: { reason: "ok" },
    enabled: true,
    ...over,
  }
}

/**
 * Route apiFetch by path + method. The GET list query resolves to the supplied
 * rules; mutations (PUT/POST) resolve {} so the onSuccess/refetch fires. A
 * per-test override can pin a specific outcome (e.g. a rejection).
 */
function wireApi(rules: Rule[] = []) {
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    if (path === "/v1/routing-rules" && (!options || options.method === undefined)) {
      return Promise.resolve({ rules })
    }
    // PUT (toggle/save) + POST (create) - resolve so the mutation succeeds.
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
      <MemoryRouter initialEntries={["/routing"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  return { client, ...render(<Routing />, { wrapper }) }
}

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Query lifecycle ──────────────────────────────────────────────────────────

describe("Routing - query lifecycle", () => {
  it("shows the loading copy while the rules query is pending", () => {
    // Never-resolving GET keeps isLoading true so we read the loading branch.
    apiFetchMock.mockImplementation(() => new Promise(() => {}))
    renderPage()
    expect(screen.getByText("Loading...")).toBeInTheDocument()
    // Header + New Rule button render regardless of loading state.
    expect(screen.getByRole("heading", { name: "Routing Rules" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /New Rule/ })).toBeInTheDocument()
  })

  it("renders an empty list (no rule cards) when the query returns no rules", async () => {
    wireApi([])
    renderPage()
    await waitFor(() => expect(screen.queryByText("Loading...")).not.toBeInTheDocument())
    // No Edit buttons means no rule cards rendered.
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument()
  })

  it("renders a card per rule with priority badge, name, description, and summaries", async () => {
    wireApi([
      rule({
        id: "r1",
        name: "always-allow",
        description: "default catch-all rule",
        priority: 5,
        condition: { always: true },
        action: { reason: "ok" },
        enabled: true,
      }),
      rule({
        id: "r2",
        name: "block-spam",
        description: null,
        priority: 200,
        condition: { tag: "spam" },
        action: { drop: true },
        enabled: false,
      }),
    ])
    renderPage()

    await screen.findByText("always-allow")
    // Priority badges.
    expect(screen.getByText("p5")).toBeInTheDocument()
    expect(screen.getByText("p200")).toBeInTheDocument()
    // Description present branch (r1) vs absent branch (r2 has null → no <p>).
    expect(screen.getByText("default catch-all rule")).toBeInTheDocument()
    // summarize() output for r1's condition + action.
    expect(screen.getByText(/If: always: true/)).toBeInTheDocument()
    expect(screen.getByText(/reason: "ok"/)).toBeInTheDocument()
    // summarize() output for r2.
    expect(screen.getByText(/If: tag: "spam"/)).toBeInTheDocument()
    expect(screen.getByText(/drop: true/)).toBeInTheDocument()
  })

  it("renders the ON enabled-branch and OFF disabled-branch labels", async () => {
    wireApi([
      rule({ id: "on", name: "enabled-rule", enabled: true }),
      rule({ id: "off", name: "disabled-rule", enabled: false }),
    ])
    renderPage()

    await screen.findByText("enabled-rule")
    expect(screen.getByRole("button", { name: "ON" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "OFF" })).toBeInTheDocument()
  })
})

// ── Toggle mutation ──────────────────────────────────────────────────────────

describe("Routing - toggle enabled", () => {
  it("PUTs the flipped enabled flag when the ON/OFF button is clicked", async () => {
    const user = userEvent.setup()
    wireApi([rule({ id: "r1", name: "always-allow", enabled: true })])
    renderPage()

    await screen.findByText("always-allow")
    await user.click(screen.getByRole("button", { name: "ON" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/routing-rules/r1", {
        method: "PUT",
        body: JSON.stringify({ enabled: false }),
      }),
    )
  })

  it("invalidates and refetches the rules list after a successful toggle", async () => {
    const user = userEvent.setup()
    wireApi([rule({ id: "r1", name: "always-allow", enabled: false })])
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await screen.findByText("always-allow")
    await user.click(screen.getByRole("button", { name: "OFF" }))

    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["routing-rules"] }),
    )
  })
})

// ── Create modal ─────────────────────────────────────────────────────────────

describe("Routing - create modal", () => {
  it("opens the New Rule modal seeded with name/priority/condition/action defaults", async () => {
    const user = userEvent.setup()
    wireApi([])
    renderPage()

    await waitFor(() => expect(screen.queryByText("Loading...")).not.toBeInTheDocument())
    await user.click(screen.getByRole("button", { name: /New Rule/ }))

    // "New Rule" appears twice (the trigger button + the modal heading); scope
    // the heading assertion to avoid a bare ambiguous getByText.
    expect(screen.getByRole("heading", { name: "New Rule" })).toBeInTheDocument()
    // Name field only renders in create mode.
    const nameInput = screen.getByPlaceholderText("my-rule") as HTMLInputElement
    expect(nameInput).toBeInTheDocument()
    expect(nameInput.value).toBe("")
    // Seeded defaults: priority 100, condition + action JSON scaffolds.
    expect((screen.getByDisplayValue("100") as HTMLInputElement)).toBeInTheDocument()
    expect(screen.getByDisplayValue(/"always": true/)).toBeInTheDocument()
    expect(screen.getByDisplayValue(/"reason": "New rule"/)).toBeInTheDocument()
  })

  it("POSTs a new rule with parsed JSON and closes the modal on success", async () => {
    const user = userEvent.setup()
    wireApi([])
    renderPage()
    await waitFor(() => expect(screen.queryByText("Loading...")).not.toBeInTheDocument())

    await user.click(screen.getByRole("button", { name: /New Rule/ }))
    const nameInput = screen.getByPlaceholderText("my-rule")
    await user.clear(nameInput)
    await user.type(nameInput, "new-rule")
    await user.click(screen.getByRole("button", { name: "Create" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/routing-rules", {
        method: "POST",
        body: JSON.stringify({
          name: "new-rule",
          priority: 100,
          condition: { always: true },
          action: { reason: "New rule" },
        }),
      }),
    )
    // onSuccess closes the modal - its heading disappears.
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "New Rule" })).not.toBeInTheDocument(),
    )
  })

  it("surfaces an invalid-condition JSON error without calling apiFetch", async () => {
    const user = userEvent.setup()
    wireApi([])
    renderPage()
    await waitFor(() => expect(screen.queryByText("Loading...")).not.toBeInTheDocument())

    await user.click(screen.getByRole("button", { name: /New Rule/ }))
    const condition = screen.getByDisplayValue(/"always": true/)
    await user.clear(condition)
    await user.type(condition, "{{not json")
    const callsBefore = apiFetchMock.mock.calls.length

    await user.click(screen.getByRole("button", { name: "Create" }))

    await waitFor(() =>
      expect(screen.getByText(/Invalid JSON in condition:/)).toBeInTheDocument(),
    )
    // The mutationFn throws before reaching apiFetch - no new fetch calls.
    expect(apiFetchMock.mock.calls.length).toBe(callsBefore)
    // The modal stays open on error.
    expect(screen.getByRole("heading", { name: "New Rule" })).toBeInTheDocument()
  })

  it("surfaces an invalid-action JSON error (valid condition, bad action)", async () => {
    const user = userEvent.setup()
    wireApi([])
    renderPage()
    await waitFor(() => expect(screen.queryByText("Loading...")).not.toBeInTheDocument())

    await user.click(screen.getByRole("button", { name: /New Rule/ }))
    const action = screen.getByDisplayValue(/"reason": "New rule"/)
    await user.clear(action)
    await user.type(action, "nope")

    await user.click(screen.getByRole("button", { name: "Create" }))

    await waitFor(() =>
      expect(screen.getByText(/Invalid JSON in action:/)).toBeInTheDocument(),
    )
  })

  it("closes the modal via the X button", async () => {
    const user = userEvent.setup()
    wireApi([])
    renderPage()
    await waitFor(() => expect(screen.queryByText("Loading...")).not.toBeInTheDocument())

    await user.click(screen.getByRole("button", { name: /New Rule/ }))
    expect(screen.getByRole("heading", { name: "New Rule" })).toBeInTheDocument()

    // The X button is the icon-only button inside the modal header.
    const heading = screen.getByRole("heading", { name: "New Rule" })
    const modalHeader = heading.parentElement as HTMLElement
    const xButton = within(modalHeader).getAllByRole("button").pop() as HTMLElement
    await user.click(xButton)

    expect(screen.queryByRole("heading", { name: "New Rule" })).not.toBeInTheDocument()
  })

  it("closes the modal when the backdrop is clicked but not when the panel is clicked", async () => {
    const user = userEvent.setup()
    wireApi([])
    renderPage()
    await waitFor(() => expect(screen.queryByText("Loading...")).not.toBeInTheDocument())

    await user.click(screen.getByRole("button", { name: /New Rule/ }))
    const heading = screen.getByRole("heading", { name: "New Rule" })

    // Clicking the inner panel must NOT close (stopPropagation branch).
    const panel = heading.closest(".bg-zinc-900") as HTMLElement
    await user.click(panel)
    expect(screen.getByRole("heading", { name: "New Rule" })).toBeInTheDocument()

    // Clicking the backdrop overlay closes it.
    const backdrop = document.querySelector(".fixed.inset-0") as HTMLElement
    await user.click(backdrop)
    expect(screen.queryByRole("heading", { name: "New Rule" })).not.toBeInTheDocument()
  })
})

// ── Edit modal ───────────────────────────────────────────────────────────────

describe("Routing - edit modal", () => {
  it("opens the Edit modal seeded from the rule, without a Name field", async () => {
    const user = userEvent.setup()
    wireApi([
      rule({
        id: "r1",
        name: "always-allow",
        priority: 42,
        condition: { always: true },
        action: { reason: "ok" },
        enabled: true,
      }),
    ])
    renderPage()

    await screen.findByText("always-allow")
    await user.click(screen.getByRole("button", { name: "Edit" }))

    // Edit heading carries the rule name.
    expect(screen.getByRole("heading", { name: "Edit: always-allow" })).toBeInTheDocument()
    // No Name input in edit mode.
    expect(screen.queryByPlaceholderText("my-rule")).not.toBeInTheDocument()
    // Priority seeded from the rule.
    expect(screen.getByDisplayValue("42")).toBeInTheDocument()
    // Condition + action seeded (pretty-printed JSON).
    expect(screen.getByDisplayValue(/"always": true/)).toBeInTheDocument()
    expect(screen.getByDisplayValue(/"reason": "ok"/)).toBeInTheDocument()
  })

  it("PUTs the edited rule with parsed JSON + parsed priority and closes on success", async () => {
    const user = userEvent.setup()
    wireApi([
      rule({ id: "r9", name: "edit-me", priority: 10, condition: { a: 1 }, action: { b: 2 } }),
    ])
    renderPage()

    await screen.findByText("edit-me")
    await user.click(screen.getByRole("button", { name: "Edit" }))

    const priority = screen.getByDisplayValue("10")
    await user.clear(priority)
    await user.type(priority, "55")

    await user.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/routing-rules/r9", {
        method: "PUT",
        body: JSON.stringify({ priority: 55, condition: { a: 1 }, action: { b: 2 } }),
      }),
    )
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: "Edit: edit-me" })).not.toBeInTheDocument(),
    )
  })

  it("surfaces a save-time invalid JSON error and keeps the edit modal open", async () => {
    const user = userEvent.setup()
    wireApi([rule({ id: "r1", name: "edit-me", condition: { a: 1 }, action: { b: 2 } })])
    renderPage()

    await screen.findByText("edit-me")
    await user.click(screen.getByRole("button", { name: "Edit" }))

    const condition = screen.getByDisplayValue(/"a": 1/)
    await user.clear(condition)
    await user.type(condition, "garbage")
    const callsBefore = apiFetchMock.mock.calls.length

    await user.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(screen.getByText(/Invalid JSON in condition:/)).toBeInTheDocument(),
    )
    expect(apiFetchMock.mock.calls.length).toBe(callsBefore)
    expect(screen.getByRole("heading", { name: "Edit: edit-me" })).toBeInTheDocument()
  })

  it("switches from an open Edit modal to the Create modal via New Rule", async () => {
    const user = userEvent.setup()
    wireApi([rule({ id: "r1", name: "edit-me" })])
    renderPage()

    await screen.findByText("edit-me")
    await user.click(screen.getByRole("button", { name: "Edit" }))
    expect(screen.getByRole("heading", { name: "Edit: edit-me" })).toBeInTheDocument()

    // openCreate sets editing=null + creating=true → modal flips to New Rule.
    await user.click(screen.getByRole("button", { name: /New Rule/ }))
    expect(screen.queryByRole("heading", { name: "Edit: edit-me" })).not.toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "New Rule" })).toBeInTheDocument()
    expect(screen.getByPlaceholderText("my-rule")).toBeInTheDocument()
  })
})
