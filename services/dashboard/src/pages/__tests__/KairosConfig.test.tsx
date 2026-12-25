/**
 * KairosConfig page - per-detector knob config UI coverage.
 *
 * The page's only I/O seam is `apiFetch` from "../lib/api". We mock that
 * module and let the real react-query tree (useQuery + per-knob useMutation,
 * queryClient.invalidateQueries on success) run against a fresh,
 * retry-disabled QueryClient. A path-routed apiFetch pins the config GET and
 * the PUT/DELETE mutation outcomes.
 *
 * Branch surface exercised:
 *   - loading state (Refresh button disabled + spinner class while pending),
 *   - empty state (EmptyState card: no detector rows → "No configurable detectors"),
 *   - populated grid: one DetectorCard per group, known-label mapping vs.
 *     detector_id fallback, singular ("1 knob") vs. plural ("2 knobs") count,
 *   - KnobRow: initial draft from value, dirty border-amber on edit, Save
 *     disabled until dirty, integer/float/boolean/string parse paths on Save,
 *     non-finite-number inline validation error (no PUT issued),
 *     PUT body + path assertions, mutation onError inline message,
 *     Reset confirm=true → DELETE, Reset confirm=false → no DELETE,
 *     "Last edit" toLocaleString stamp,
 *   - Refresh button refetches, mutation success invalidates the config query.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 * Extensionless imports match the project convention; depth is +1 "../"
 * because this file lives under src/pages/__tests__/.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"

// ── apiFetch mock (the page's only module dependency) ────────────────────────
vi.mock("../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../lib/api"
import KairosConfig from "../KairosConfig"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface Knob {
  detector_id: string
  key: string
  value: number | string | boolean
  data_type: "integer" | "float" | "string" | "boolean"
  description: string | null
  updated_at: string
}
interface DetectorGroup {
  detector_id: string
  knobs: Knob[]
}

function knob(over: Partial<Knob> = {}): Knob {
  return {
    detector_id: "workflow-failure-streak",
    key: "threshold",
    value: 3,
    data_type: "integer",
    description: null,
    updated_at: "2026-05-01T20:42:00.000Z",
    ...over,
  }
}

function group(over: Partial<DetectorGroup> = {}): DetectorGroup {
  return {
    detector_id: "workflow-failure-streak",
    knobs: [knob()],
    ...over,
  }
}

/** Route apiFetch by path/method. The config GET (/v1/kairos/config) returns
 *  `config`; PUT/DELETE mutations resolve with `mutate` (or run a custom fn so
 *  we can pin errors / never-resolving busy states). */
function wireApi(opts: {
  config?: DetectorGroup[] | (() => Promise<unknown>)
  mutate?: () => Promise<unknown>
} = {}) {
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    if (options?.method === "PUT" || options?.method === "DELETE") {
      if (opts.mutate) return opts.mutate()
      return Promise.resolve({ ok: true })
    }
    // GET config
    const c = opts.config
    if (typeof c === "function") return c()
    return Promise.resolve({ detectors: c ?? [] })
  })
}

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, refetchInterval: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
}

function renderPage() {
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/kairos-config"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  return { client, ...render(<KairosConfig />, { wrapper }) }
}

/** A knob row's outer container holds the key, input, Save/Reset buttons and
 *  the optional error/last-edit lines. Locate it from the unique key label. */
function rowFor(key: string): HTMLElement {
  const keyEl = screen.getByText(key)
  let el: HTMLElement | null = keyEl
  while (el && !el.className.includes("bg-zinc-950/40")) el = el.parentElement
  return el as HTMLElement
}

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Header + loading ─────────────────────────────────────────────────────────

describe("KairosConfig - header + loading", () => {
  it("renders the title and helper copy", async () => {
    wireApi({ config: [] })
    renderPage()
    expect(screen.getByText("KAIROS Config")).toBeInTheDocument()
    expect(screen.getByText(/Per-detector knobs/)).toBeInTheDocument()
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/kairos/config"))
  })

  it("disables Refresh and spins its icon while the config query is pending", () => {
    // A never-resolving GET keeps isLoading true so we can read the initial state.
    wireApi({ config: () => new Promise<never>(() => {}) })
    renderPage()
    const refresh = screen.getByRole("button", { name: /Refresh/ })
    expect(refresh).toBeDisabled()
    // The RefreshCw icon carries animate-spin while loading.
    expect(refresh.querySelector(".animate-spin")).not.toBeNull()
  })

  it("re-enables Refresh once the query resolves", async () => {
    wireApi({ config: [] })
    renderPage()
    const refresh = screen.getByRole("button", { name: /Refresh/ })
    await waitFor(() => expect(refresh).not.toBeDisabled())
    expect(refresh.querySelector(".animate-spin")).toBeNull()
  })
})

// ── Empty state ──────────────────────────────────────────────────────────────

describe("KairosConfig - empty state", () => {
  it("renders the EmptyState card when no detectors have config rows", async () => {
    wireApi({ config: [] })
    renderPage()
    await waitFor(() =>
      expect(screen.getByText("No configurable detectors")).toBeInTheDocument(),
    )
    expect(screen.getByText(/No rows in/)).toBeInTheDocument()
    expect(screen.getByText("kairos_detector_config")).toBeInTheDocument()
    expect(screen.getByText(/migrate-099/)).toBeInTheDocument()
  })

  it("treats a missing detectors field as empty (data?.detectors ?? [])", async () => {
    apiFetchMock.mockResolvedValue({})
    renderPage()
    await waitFor(() =>
      expect(screen.getByText("No configurable detectors")).toBeInTheDocument(),
    )
  })
})

// ── Populated grid: cards + labels + counts ──────────────────────────────────

describe("KairosConfig - detector cards", () => {
  it("renders one card per detector with the friendly label and the detector id", async () => {
    wireApi({
      config: [
        group({ detector_id: "workflow-failure-streak", knobs: [knob({ key: "k1" })] }),
        group({ detector_id: "litellm-error-spike", knobs: [knob({ detector_id: "litellm-error-spike", key: "k2" })] }),
      ],
    })
    renderPage()

    await waitFor(() => expect(screen.getByText("Workflow Failure Streak")).toBeInTheDocument())
    expect(screen.getByText("LiteLLM Error Spike")).toBeInTheDocument()
    // Each card stamps its raw detector_id under the label.
    expect(screen.getByText("workflow-failure-streak")).toBeInTheDocument()
    expect(screen.getByText("litellm-error-spike")).toBeInTheDocument()
  })

  it("falls back to the detector_id when it has no friendly label mapping", async () => {
    wireApi({
      config: [group({ detector_id: "unmapped-detector", knobs: [knob({ detector_id: "unmapped-detector", key: "kx" })] })],
    })
    renderPage()
    // The raw id is used as the label (appears as both label and the mono id line).
    await waitFor(() => expect(screen.getAllByText("unmapped-detector").length).toBeGreaterThanOrEqual(1))
  })

  it("uses the singular 'knob' count for a one-knob detector", async () => {
    wireApi({ config: [group({ knobs: [knob({ key: "only" })] })] })
    renderPage()
    await waitFor(() => expect(screen.getByText("1 knob")).toBeInTheDocument())
  })

  it("uses the plural 'knobs' count for a multi-knob detector", async () => {
    wireApi({
      config: [group({ knobs: [knob({ key: "a" }), knob({ key: "b" }), knob({ key: "c" })] })],
    })
    renderPage()
    await waitFor(() => expect(screen.getByText("3 knobs")).toBeInTheDocument())
    // All three knob rows render their keys.
    expect(screen.getByText("a")).toBeInTheDocument()
    expect(screen.getByText("b")).toBeInTheDocument()
    expect(screen.getByText("c")).toBeInTheDocument()
  })
})

// ── KnobRow: initial draft, dirty state, data-type line, last-edit ──────────

describe("KairosConfig - knob row presentation", () => {
  it("seeds the input from the knob value and stamps its data type + last edit", async () => {
    wireApi({ config: [group({ knobs: [knob({ key: "threshold", value: 5, data_type: "integer" })] })] })
    renderPage()

    await waitFor(() => expect(screen.getByText("threshold")).toBeInTheDocument())
    const row = within(rowFor("threshold"))
    const input = row.getByRole("textbox") as HTMLInputElement
    expect(input.value).toBe("5")
    // The data type appears uppercased-by-CSS but the DOM text is the raw type.
    expect(row.getByText("integer")).toBeInTheDocument()
    // The last-edit line renders the locale-formatted updated_at.
    const expected = new Date("2026-05-01T20:42:00.000Z").toLocaleString()
    expect(row.getByText(new RegExp(`Last edit: ${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`))).toBeInTheDocument()
  })

  it("keeps Save disabled until the input is edited, then marks the field dirty", async () => {
    const user = userEvent.setup()
    wireApi({ config: [group({ knobs: [knob({ key: "threshold", value: 3 })] })] })
    renderPage()

    await waitFor(() => expect(screen.getByText("threshold")).toBeInTheDocument())
    const row = within(rowFor("threshold"))
    const input = row.getByRole("textbox") as HTMLInputElement
    const save = row.getByRole("button", { name: /Save/ })

    expect(save).toBeDisabled()
    expect(input.className).not.toContain("border-amber-500/50")

    await user.clear(input)
    await user.type(input, "7")
    expect(input.value).toBe("7")
    expect(save).not.toBeDisabled()
    expect(input.className).toContain("border-amber-500/50")
  })
})

// ── KnobRow: Save mutation parse paths + PUT assertions ──────────────────────

describe("KairosConfig - save (PUT) parse paths", () => {
  it("PUTs an integer-parsed value to the knob endpoint", async () => {
    const user = userEvent.setup()
    wireApi({ config: [group({ detector_id: "workflow-failure-streak", knobs: [knob({ key: "threshold", value: 3, data_type: "integer" })] })] })
    renderPage()

    await waitFor(() => expect(screen.getByText("threshold")).toBeInTheDocument())
    const row = within(rowFor("threshold"))
    const input = row.getByRole("textbox")
    await user.clear(input)
    await user.type(input, "9")
    await user.click(row.getByRole("button", { name: /Save/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/kairos/config/workflow-failure-streak/threshold",
        { method: "PUT", body: JSON.stringify({ value: 9 }) },
      ),
    )
  })

  it("PUTs a float-parsed value", async () => {
    const user = userEvent.setup()
    wireApi({ config: [group({ knobs: [knob({ key: "ratio", value: 1.0, data_type: "float" })] })] })
    renderPage()

    await waitFor(() => expect(screen.getByText("ratio")).toBeInTheDocument())
    const row = within(rowFor("ratio"))
    const input = row.getByRole("textbox")
    await user.clear(input)
    await user.type(input, "2.5")
    await user.click(row.getByRole("button", { name: /Save/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/kairos/config/workflow-failure-streak/ratio",
        { method: "PUT", body: JSON.stringify({ value: 2.5 }) },
      ),
    )
  })

  it("PUTs a boolean true when the draft is the literal 'true'", async () => {
    const user = userEvent.setup()
    wireApi({ config: [group({ knobs: [knob({ key: "enabled", value: false, data_type: "boolean" })] })] })
    renderPage()

    await waitFor(() => expect(screen.getByText("enabled")).toBeInTheDocument())
    const row = within(rowFor("enabled"))
    const input = row.getByRole("textbox")
    await user.clear(input)
    await user.type(input, "true")
    await user.click(row.getByRole("button", { name: /Save/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/kairos/config/workflow-failure-streak/enabled",
        { method: "PUT", body: JSON.stringify({ value: true }) },
      ),
    )
  })

  it("PUTs a boolean false for any non-'true' draft", async () => {
    const user = userEvent.setup()
    wireApi({ config: [group({ knobs: [knob({ key: "enabled", value: true, data_type: "boolean" })] })] })
    renderPage()

    await waitFor(() => expect(screen.getByText("enabled")).toBeInTheDocument())
    const row = within(rowFor("enabled"))
    const input = row.getByRole("textbox")
    await user.clear(input)
    await user.type(input, "false")
    await user.click(row.getByRole("button", { name: /Save/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/kairos/config/workflow-failure-streak/enabled",
        { method: "PUT", body: JSON.stringify({ value: false }) },
      ),
    )
  })

  it("PUTs the raw string for a string knob", async () => {
    const user = userEvent.setup()
    wireApi({ config: [group({ knobs: [knob({ key: "label", value: "old", data_type: "string" })] })] })
    renderPage()

    await waitFor(() => expect(screen.getByText("label")).toBeInTheDocument())
    const row = within(rowFor("label"))
    const input = row.getByRole("textbox")
    await user.clear(input)
    await user.type(input, "hello")
    await user.click(row.getByRole("button", { name: /Save/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/kairos/config/workflow-failure-streak/label",
        { method: "PUT", body: JSON.stringify({ value: "hello" }) },
      ),
    )
  })

  it("rejects a non-numeric draft for a number knob with an inline error and issues no PUT", async () => {
    const user = userEvent.setup()
    wireApi({ config: [group({ knobs: [knob({ key: "threshold", value: 3, data_type: "integer" })] })] })
    renderPage()

    await waitFor(() => expect(screen.getByText("threshold")).toBeInTheDocument())
    const row = within(rowFor("threshold"))
    const input = row.getByRole("textbox")
    await user.clear(input)
    await user.type(input, "abc")
    await user.click(row.getByRole("button", { name: /Save/ }))

    // Local validation fires before any mutation; the message is surfaced inline.
    expect(row.getByText("threshold must be a number")).toBeInTheDocument()
    // No PUT was sent (only the initial GET ran).
    const putCalls = apiFetchMock.mock.calls.filter(
      ([, o]: [string, RequestInit?]) => o?.method === "PUT",
    )
    expect(putCalls).toHaveLength(0)
  })
})

// ── KnobRow: mutation onError → inline message ───────────────────────────────

describe("KairosConfig - save error surface", () => {
  it("renders the server validation message inline when the PUT rejects", async () => {
    const user = userEvent.setup()
    wireApi({
      config: [group({ knobs: [knob({ key: "threshold", value: 3, data_type: "integer" })] })],
      mutate: () => Promise.reject(new Error("threshold must be >= 1")),
    })
    renderPage()

    await waitFor(() => expect(screen.getByText("threshold")).toBeInTheDocument())
    const row = within(rowFor("threshold"))
    const input = row.getByRole("textbox")
    await user.clear(input)
    await user.type(input, "0")
    await user.click(row.getByRole("button", { name: /Save/ }))

    await waitFor(() => expect(row.getByText("threshold must be >= 1")).toBeInTheDocument())
  })
})

// ── KnobRow: Reset (DELETE) with confirm gating ──────────────────────────────

describe("KairosConfig - reset (DELETE)", () => {
  it("DELETEs the row when the confirm dialog is accepted", async () => {
    const user = userEvent.setup()
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true)
    wireApi({ config: [group({ detector_id: "workflow-failure-streak", knobs: [knob({ key: "threshold" })] })] })
    renderPage()

    await waitFor(() => expect(screen.getByText("threshold")).toBeInTheDocument())
    const row = within(rowFor("threshold"))
    await user.click(row.getByRole("button", { name: /Reset/ }))

    expect(confirmSpy).toHaveBeenCalled()
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/kairos/config/workflow-failure-streak/threshold",
        { method: "DELETE" },
      ),
    )
  })

  it("does not DELETE when the confirm dialog is cancelled", async () => {
    const user = userEvent.setup()
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false)
    wireApi({ config: [group({ knobs: [knob({ key: "threshold" })] })] })
    renderPage()

    await waitFor(() => expect(screen.getByText("threshold")).toBeInTheDocument())
    const row = within(rowFor("threshold"))
    await user.click(row.getByRole("button", { name: /Reset/ }))

    expect(confirmSpy).toHaveBeenCalled()
    const deleteCalls = apiFetchMock.mock.calls.filter(
      ([, o]: [string, RequestInit?]) => o?.method === "DELETE",
    )
    expect(deleteCalls).toHaveLength(0)
  })

  it("surfaces the DELETE rejection inline", async () => {
    const user = userEvent.setup()
    vi.spyOn(window, "confirm").mockReturnValue(true)
    wireApi({
      config: [group({ knobs: [knob({ key: "threshold" })] })],
      mutate: () => Promise.reject(new Error("cannot delete: row locked")),
    })
    renderPage()

    await waitFor(() => expect(screen.getByText("threshold")).toBeInTheDocument())
    const row = within(rowFor("threshold"))
    await user.click(row.getByRole("button", { name: /Reset/ }))

    await waitFor(() => expect(row.getByText("cannot delete: row locked")).toBeInTheDocument())
  })
})

// ── Refetch + invalidate wiring ──────────────────────────────────────────────

describe("KairosConfig - refresh + invalidate", () => {
  it("refetches the config when Refresh is clicked", async () => {
    const user = userEvent.setup()
    wireApi({ config: [] })
    renderPage()

    const refresh = screen.getByRole("button", { name: /Refresh/ })
    await waitFor(() => expect(refresh).not.toBeDisabled())
    const before = apiFetchMock.mock.calls.length

    await user.click(refresh)
    await waitFor(() => expect(apiFetchMock.mock.calls.length).toBeGreaterThan(before))
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/kairos/config")
  })

  it("invalidates the kairos-config query after a successful save (onMutated)", async () => {
    const user = userEvent.setup()
    wireApi({ config: [group({ knobs: [knob({ key: "threshold", value: 3, data_type: "integer" })] })] })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    await waitFor(() => expect(screen.getByText("threshold")).toBeInTheDocument())
    const row = within(rowFor("threshold"))
    const input = row.getByRole("textbox")
    await user.clear(input)
    await user.type(input, "8")
    await user.click(row.getByRole("button", { name: /Save/ }))

    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["kairos-config"] }),
    )
  })
})
