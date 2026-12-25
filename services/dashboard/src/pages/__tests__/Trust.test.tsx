/**
 * Trust - /trust route page coverage.
 *
 * Trust lists active permission rules grouped by scope (always → project → task
 * → once), supports individual + bulk revoke, a manual CreateForm with
 * scope/dimension/effect selectors + a pattern input, and a toggleable audit
 * log tab. It wires a single collaborator - `apiFetch` from ../../lib/api -
 * through react-query:
 *   - useQuery(["trust-rules"])   → GET /v1/trust/rules?active_only=true
 *   - useQuery(["trust-audit"])   → GET /v1/trust/audit-log?limit=50 (enabled
 *                                   only once the audit log is shown)
 *   - useMutation(revoke)         → DELETE /v1/trust/rules/:id → invalidate rules
 *   - CreateForm submit           → POST /v1/trust/rules → onCreated() invalidate
 *   - bulkRevokeScope             → confirm() then Promise.all(DELETE …)
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by (path, method) so reads,
 *     creates, and deletes can be driven and asserted independently.
 *   - window.confirm → stubbed per test to exercise the confirm/cancel branches
 *     of bulkRevokeScope.
 *
 * Branch surface exercised:
 *   - Loading branch ("Loading rules…"), empty branch ("No active trust rules."),
 *     and the populated grouped list (SCOPE_ORDER ordering + per-scope counts).
 *   - Effect badge colour map: allow (green) / deny (red) / deny_block (dark red).
 *   - Individual revoke → DELETE + rules invalidation.
 *   - bulkRevokeScope: empty no-op, confirm-cancelled no-op, confirmed bulk DELETE.
 *   - CreateForm: disabled while pattern empty, whitespace no-op, success path
 *     (POST body shape, pattern clear, onCreated invalidate), error path (error
 *     message rendered), and the scope/dimension/effect selects.
 *   - Audit log toggle: hidden by default (query disabled), shown on click,
 *     entry colour map for hard_limit_block / revoke / grant / use(default).
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). The test lives
 * in src/pages/__tests__/, so the page is "../Trust" and lib gains one extra
 * "../". Extensionless imports match the project convention.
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
import Trust from "../Trust"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

type Scope = "once" | "task" | "project" | "always"
type Dimension = "source" | "tool" | "action"
type Effect = "allow" | "deny" | "deny_block"

interface TrustRule {
  id: string
  scope: Scope
  dimension: Dimension
  pattern: string
  effect: Effect
  task_id: string | null
  project_id: string | null
  created_at: string
  revoked_at: string | null
}

interface AuditEntry {
  id: string
  event_type: "grant" | "revoke" | "use" | "hard_limit_block"
  rule_id: string | null
  task_id: string | null
  pattern: string
  triggered_by: string
  created_at: string
}

function rule(over: Partial<TrustRule> = {}): TrustRule {
  return {
    id: "r-1",
    scope: "always",
    dimension: "tool",
    pattern: "Bash(git status)",
    effect: "allow",
    task_id: null,
    project_id: null,
    created_at: "2026-05-01T00:00:00.000Z",
    revoked_at: null,
    ...over,
  }
}

function audit(over: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: "a-1",
    event_type: "use",
    rule_id: "r-1",
    task_id: null,
    pattern: "web_fetch:arxiv.org",
    triggered_by: "orchestrator",
    created_at: "2026-05-01T18:30:00.000Z",
    ...over,
  }
}

interface WireOpts {
  rules?: TrustRule[]
  rulesLoading?: boolean
  audit?: AuditEntry[]
  /** Reject the rules read to leave react-query without data. */
  rulesReject?: boolean
  /** Force POST /v1/trust/rules to reject with this message. */
  postReject?: string
  /** vi.fn() to observe DELETE calls; defaults to a resolved spy. */
  del?: Mock
  /** vi.fn() to observe POST calls; defaults to a resolved spy. */
  post?: Mock
}

/** Route apiFetch by path + method so reads/creates/deletes are independent.
 *  When `rulesLoading` is set the rules read never resolves, pinning the
 *  isLoading branch. */
function wireApi(opts: WireOpts = {}) {
  const del = opts.del ?? vi.fn().mockResolvedValue({ ok: true })
  const post = opts.post ?? vi.fn().mockResolvedValue({ ok: true })

  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method ?? "GET"

    if (path === "/v1/trust/rules?active_only=true") {
      if (opts.rulesLoading) return new Promise(() => {}) // never settles → isLoading
      if (opts.rulesReject) return Promise.reject(new Error("boom"))
      return Promise.resolve({ rules: opts.rules ?? [] })
    }
    if (path === "/v1/trust/audit-log?limit=50") {
      return Promise.resolve({ entries: opts.audit ?? [] })
    }
    if (path === "/v1/trust/rules" && method === "POST") {
      if (opts.postReject) return Promise.reject(new Error(opts.postReject))
      return post(path, options)
    }
    if (path.startsWith("/v1/trust/rules/") && method === "DELETE") {
      return del(path, options)
    }
    return Promise.resolve(undefined)
  })

  return { del, post }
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
      <MemoryRouter initialEntries={["/trust"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  const utils = render(<Trust />, { wrapper })
  return { client, ...utils }
}

const patternInput = () =>
  screen.getByPlaceholderText(/Pattern - e\.g\./) as HTMLInputElement
const createButton = () => screen.getByRole("button", { name: /Create/ })

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

// ── Static shell ─────────────────────────────────────────────────────────────

describe("Trust - shell + create form", () => {
  it("renders the heading, intro copy, and the manual create form", async () => {
    renderPage()

    expect(screen.getByRole("heading", { name: "Trust" })).toBeInTheDocument()
    expect(screen.getByText(/Cascading evaluation/)).toBeInTheDocument()
    expect(screen.getByText("Create rule manually")).toBeInTheDocument()

    // Create button is disabled until a pattern is typed.
    expect(createButton()).toBeDisabled()

    // The audit-log toggle defaults to "Show".
    expect(screen.getByRole("button", { name: /Show audit log/ })).toBeInTheDocument()

    // Rules read fired.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/trust/rules?active_only=true"),
    )
  })

  it("renders the three selectors with their default values", () => {
    renderPage()
    const selects = screen.getAllByRole("combobox") as HTMLSelectElement[]
    // scope, dimension, effect - in DOM order.
    expect(selects[0].value).toBe("always")
    expect(selects[1].value).toBe("tool")
    expect(selects[2].value).toBe("allow")
  })
})

// ── Loading / empty branches ─────────────────────────────────────────────────

describe("Trust - loading + empty", () => {
  it("shows the loading copy while the rules query is in flight", () => {
    wireApi({ rulesLoading: true })
    renderPage()
    expect(screen.getByText("Loading rules…")).toBeInTheDocument()
    expect(screen.queryByText("No active trust rules.")).not.toBeInTheDocument()
  })

  it("renders the empty state when there are no active rules", async () => {
    wireApi({ rules: [] })
    renderPage()
    expect(await screen.findByText("No active trust rules.")).toBeInTheDocument()
    expect(
      screen.getByText(/Rules accumulate as you tap permission-prompt scope buttons/),
    ).toBeInTheDocument()
  })

  it("treats a rejected rules read as the empty state (data undefined)", async () => {
    wireApi({ rulesReject: true })
    renderPage()
    // data is undefined → (data?.rules.length ?? 0) === 0 → empty branch.
    expect(await screen.findByText("No active trust rules.")).toBeInTheDocument()
  })
})

// ── Populated grouped list ───────────────────────────────────────────────────

describe("Trust - grouped rule list", () => {
  it("groups rules by scope in SCOPE_ORDER with per-scope counts and labels", async () => {
    wireApi({
      rules: [
        rule({ id: "once-1", scope: "once", pattern: "once-pat" }),
        rule({ id: "always-1", scope: "always", pattern: "always-pat" }),
        rule({ id: "always-2", scope: "always", pattern: "always-pat-2" }),
        rule({ id: "project-1", scope: "project", pattern: "project-pat" }),
        rule({ id: "task-1", scope: "task", pattern: "task-pat" }),
      ],
    })
    renderPage()

    // Headers carry the human label + the count.
    const alwaysHeader = (await screen.findByText("Always (global)")).closest("h2") as HTMLElement
    expect(within(alwaysHeader).getByText("(2)")).toBeInTheDocument()
    expect(screen.getByText("Project-scoped")).toBeInTheDocument()
    expect(screen.getByText("Task-scoped (auto-revoked on completion)")).toBeInTheDocument()
    expect(screen.getByText("Once (ephemeral)")).toBeInTheDocument()

    // Section ordering follows SCOPE_ORDER: always, project, task, once. The
    // CreateForm also has a level-2 heading ("Create rule manually"), so drop it
    // and strip the "(n)" count suffix before comparing the scope sections.
    const headers = screen
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.textContent?.replace(/\s*\(\d+\)\s*$/, "").trim())
      .filter((t) => t !== "Create rule manually")
    expect(headers).toEqual([
      "Always (global)",
      "Project-scoped",
      "Task-scoped (auto-revoked on completion)",
      "Once (ephemeral)",
    ])

    // Patterns render.
    expect(screen.getByText("always-pat")).toBeInTheDocument()
    expect(screen.getByText("once-pat")).toBeInTheDocument()
  })

  it("colours the effect badge per allow / deny / deny_block", async () => {
    wireApi({
      rules: [
        rule({ id: "e-allow", effect: "allow", pattern: "p-allow" }),
        rule({ id: "e-deny", effect: "deny", pattern: "p-deny" }),
        rule({ id: "e-block", effect: "deny_block", pattern: "p-block" }),
      ],
    })
    renderPage()

    // Scope each badge by walking up from the (unique) pattern cell to its <li>.
    const allowLi = (await screen.findByText("p-allow")).closest("li") as HTMLElement
    const denyLi = screen.getByText("p-deny").closest("li") as HTMLElement
    const blockLi = screen.getByText("p-block").closest("li") as HTMLElement

    expect(within(allowLi).getByText("allow").className).toContain("bg-green-500/20")
    expect(within(denyLi).getByText("deny").className).toContain("bg-red-500/20")
    expect(within(blockLi).getByText("deny_block").className).toContain("bg-red-700/30")

    // Dimension label renders too.
    expect(within(allowLi).getByText("tool")).toBeInTheDocument()
  })
})

// ── Individual revoke ────────────────────────────────────────────────────────

describe("Trust - individual revoke", () => {
  it("DELETEs the rule and invalidates the rules query on click", async () => {
    const user = userEvent.setup()
    const del = vi.fn().mockResolvedValue({ ok: true })
    wireApi({ rules: [rule({ id: "kill-me", pattern: "doomed" })], del })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    const li = (await screen.findByText("doomed")).closest("li") as HTMLElement
    // The per-row revoke button carries title="Revoke".
    const revokeBtn = within(li).getByTitle("Revoke")
    await user.click(revokeBtn)

    await waitFor(() =>
      expect(del).toHaveBeenCalledWith(
        "/v1/trust/rules/kill-me",
        expect.objectContaining({ method: "DELETE" }),
      ),
    )
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["trust-rules"] }),
    )
  })
})

// ── Bulk revoke per scope ────────────────────────────────────────────────────

describe("Trust - bulk revoke", () => {
  it("bulk-DELETEs every rule in a scope after the confirm is accepted", async () => {
    const user = userEvent.setup()
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true)
    const del = vi.fn().mockResolvedValue({ ok: true })
    wireApi({
      rules: [
        rule({ id: "a1", scope: "always", pattern: "always-a" }),
        rule({ id: "a2", scope: "always", pattern: "always-b" }),
        rule({ id: "p1", scope: "project", pattern: "project-a" }),
      ],
      del,
    })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    // Scope the "Revoke all" button to the Always section header.
    const alwaysSection = (await screen.findByText("Always (global)")).closest("div") as HTMLElement
    await user.click(within(alwaysSection).getByRole("button", { name: /Revoke all/ }))

    expect(confirmSpy).toHaveBeenCalledWith("Revoke all 2 always-scope rule(s)?")
    await waitFor(() => {
      expect(del).toHaveBeenCalledWith("/v1/trust/rules/a1", expect.objectContaining({ method: "DELETE" }))
      expect(del).toHaveBeenCalledWith("/v1/trust/rules/a2", expect.objectContaining({ method: "DELETE" }))
    })
    // Only the always-scope rules were deleted (project-a untouched).
    expect(del).not.toHaveBeenCalledWith("/v1/trust/rules/p1", expect.anything())
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["trust-rules"] }),
    )
  })

  it("does nothing when the confirm is cancelled", async () => {
    const user = userEvent.setup()
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false)
    const del = vi.fn().mockResolvedValue({ ok: true })
    wireApi({ rules: [rule({ id: "a1", scope: "always", pattern: "always-a" })], del })
    renderPage()

    const alwaysSection = (await screen.findByText("Always (global)")).closest("div") as HTMLElement
    await user.click(within(alwaysSection).getByRole("button", { name: /Revoke all/ }))

    expect(confirmSpy).toHaveBeenCalled()
    expect(del).not.toHaveBeenCalled()
  })
})

// ── CreateForm ───────────────────────────────────────────────────────────────

describe("Trust - create form", () => {
  it("keeps Create disabled for an empty or whitespace-only pattern", async () => {
    const user = userEvent.setup()
    wireApi({ rules: [] })
    renderPage()

    expect(createButton()).toBeDisabled()
    await user.type(patternInput(), "   ")
    // Whitespace-only → trim() empty → still disabled.
    expect(createButton()).toBeDisabled()
  })

  it("POSTs the chosen scope/dimension/effect + trimmed pattern, clears, and invalidates", async () => {
    const user = userEvent.setup()
    const post = vi.fn().mockResolvedValue({ ok: true })
    wireApi({ rules: [], post })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    const selects = screen.getAllByRole("combobox") as HTMLSelectElement[]
    await user.selectOptions(selects[0], "project") // scope
    await user.selectOptions(selects[1], "source") // dimension
    await user.selectOptions(selects[2], "deny_block") // effect

    await user.type(patternInput(), "  web_fetch:arxiv.org  ")
    expect(createButton()).toBeEnabled()
    await user.click(createButton())

    await waitFor(() =>
      expect(post).toHaveBeenCalledWith(
        "/v1/trust/rules",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            scope: "project",
            dimension: "source",
            pattern: "web_fetch:arxiv.org",
            effect: "deny_block",
          }),
        }),
      ),
    )
    // Pattern is cleared and onCreated() invalidates the rules query.
    await waitFor(() => expect(patternInput().value).toBe(""))
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["trust-rules"] }),
    )
  })

  it("renders the error message when the POST rejects", async () => {
    const user = userEvent.setup()
    wireApi({ rules: [], postReject: "pattern already exists" })
    renderPage()

    await user.type(patternInput(), "Bash(rm -rf /)")
    await user.click(createButton())

    expect(await screen.findByText("pattern already exists")).toBeInTheDocument()
    // The pattern is NOT cleared on failure.
    expect(patternInput().value).toBe("Bash(rm -rf /)")
  })

  it("offers all scope, dimension, and effect options", () => {
    renderPage()
    const selects = screen.getAllByRole("combobox") as HTMLSelectElement[]
    const opts = (s: HTMLSelectElement) =>
      within(s).getAllByRole("option").map((o) => (o as HTMLOptionElement).value)

    expect(opts(selects[0])).toEqual(["always", "project", "task", "once"])
    expect(opts(selects[1])).toEqual(["tool", "source", "action"])
    expect(opts(selects[2])).toEqual(["allow", "deny", "deny_block"])
  })
})

// ── Audit log ────────────────────────────────────────────────────────────────

describe("Trust - audit log", () => {
  it("does not query the audit log until it is shown, then toggles open/closed", async () => {
    const user = userEvent.setup()
    wireApi({
      rules: [],
      audit: [audit({ id: "u-1", event_type: "use", pattern: "use-pat" })],
    })
    renderPage()

    // Audit query is disabled while hidden.
    expect(apiFetchMock).not.toHaveBeenCalledWith("/v1/trust/audit-log?limit=50")

    await user.click(screen.getByRole("button", { name: /Show audit log/ }))

    // Now the audit read fires and the toggle flips to "Hide".
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/trust/audit-log?limit=50"),
    )
    expect(await screen.findByText("use-pat")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Hide audit log/ })).toBeInTheDocument()

    // Toggling again hides the panel.
    await user.click(screen.getByRole("button", { name: /Hide audit log/ }))
    expect(screen.queryByText("use-pat")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: /Show audit log/ })).toBeInTheDocument()
  })

  it("colours each audit entry by event type", async () => {
    const user = userEvent.setup()
    wireApi({
      rules: [],
      audit: [
        audit({ id: "block-1", event_type: "hard_limit_block", pattern: "block-pat" }),
        audit({ id: "rev-1", event_type: "revoke", pattern: "revoke-pat" }),
        audit({ id: "grant-1", event_type: "grant", pattern: "grant-pat" }),
        audit({ id: "use-1", event_type: "use", pattern: "use-pat" }),
      ],
    })
    renderPage()

    await user.click(screen.getByRole("button", { name: /Show audit log/ }))

    // Each entry's outer wrapper is the .closest div two levels up from pattern.
    const wrapper = (pat: string) =>
      (screen.getByText(pat).closest("div.flex")?.parentElement) as HTMLElement

    const blockRow = await screen.findByText("block-pat")
    expect(blockRow).toBeInTheDocument()
    expect(wrapper("block-pat").className).toContain("bg-red-500/15")
    expect(wrapper("revoke-pat").className).toContain("bg-orange-500/10")
    expect(wrapper("grant-pat").className).toContain("bg-blue-500/10")
    // "use" hits the default branch.
    expect(wrapper("use-pat").className).toContain("bg-zinc-800/40")

    // hard_limit_block renders its AlertTriangle + label text.
    expect(screen.getByText("hard_limit_block")).toBeInTheDocument()
    // A non-block type renders the bare event word (scope to the audit wrapper).
    expect(within(wrapper("grant-pat")).getByText("grant")).toBeInTheDocument()
  })

  it("renders an empty audit panel when there are no entries", async () => {
    const user = userEvent.setup()
    wireApi({ rules: [], audit: [] })
    renderPage()

    await user.click(screen.getByRole("button", { name: /Show audit log/ }))
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/trust/audit-log?limit=50"),
    )
    // Panel exists (Hide button visible) but contains no audit rows.
    expect(screen.getByRole("button", { name: /Hide audit log/ })).toBeInTheDocument()
  })
})
