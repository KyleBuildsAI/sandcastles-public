/**
 * Cost - page coverage.
 *
 * The Cost page is a route component whose only I/O seam is `apiFetch`
 * from "../lib/api" (mocked here and routed by path + method). It renders the
 * ["cost", period] react-query: a total card, an optional local-routing
 * savings card, two budget progress bars (daily / monthly), and three
 * breakdown tables (By Model / By Category / By Assistant). A BudgetPanel
 * edits the daily + monthly budgets inline (always visible) and POSTs
 * /v1/cost/budget, invalidating the ["cost"] query on save.
 *
 * The page does NOT touch react-router (no useParams/useNavigate/Link), but per
 * the page-component idiom we still wrap renders in MemoryRouter + a fresh,
 * retry-disabled QueryClientProvider so the helper is robust to future router
 * usage.
 *
 * Branch / line surface we drive:
 *   - cost query: loading ("Loading..."), populated render.
 *   - period tabs: clicking a period re-keys the query → refetch with the new
 *     ?period=<p> param, and marks the active tab.
 *   - total card: cost.toFixed(4), call_count, summed tokens toLocaleString.
 *   - local_first_savings card: hidden when absent, hidden when local_calls===0,
 *     shown when local_calls>0; the "lifetime" vs period label branch; the
 *     unaudited-calls line present/absent + singular/plural pluralization.
 *   - budget bars: exceeded (red text + red bar), pct>75 (yellow bar), and the
 *     normal (green bar) branch; current/threshold formatting.
 *   - breakdown tables: By Model / By Category / By Assistant rows, and the
 *     `by_category ?? []` nullish-coalescing branch (missing field).
 *   - BudgetPanel: inputs always visible + seeded from alerts, Save disabled
 *     until a value is dirty, Save POSTs parsed floats + onSaved invalidate +
 *     transient "Saved", the "Saving..." disabled branch, the failed-save
 *     silent catch (Save re-enabled), and the useEffect that re-seeds the
 *     inputs when the alerts prop changes.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 * Extensionless imports match the project convention; from src/pages/__tests__
 * the page is "../Cost" and the api module is "../../lib/api".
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
import Cost from "../Cost"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface CostData {
  period: string
  total_cost: number
  total_input_tokens: number
  total_output_tokens: number
  call_count: number
  by_model: Array<{ model: string; cost: number; calls: number }>
  by_assistant: Array<{ assistant: string; cost: number; calls: number }>
  by_category: Array<{ category: string; cost: number; calls: number }>
  alerts: {
    daily: { threshold: number; current: number; exceeded: boolean }
    monthly: { threshold: number; current: number; exceeded: boolean }
  }
  local_first_savings?: { amount: number; local_calls: number; unaudited_local_calls: number }
}

function costData(over: Partial<CostData> = {}): CostData {
  return {
    period: "day",
    total_cost: 1.2345,
    total_input_tokens: 12000,
    total_output_tokens: 3400,
    call_count: 42,
    by_model: [{ model: "claude-opus", cost: 0.9, calls: 30 }],
    by_assistant: [{ assistant: "octagon", cost: 0.6, calls: 20 }],
    by_category: [{ category: "coding", cost: 0.4, calls: 12 }],
    alerts: {
      daily: { threshold: 10, current: 1.2345, exceeded: false },
      monthly: { threshold: 200, current: 50, exceeded: false },
    },
    ...over,
  }
}

// ── apiFetch routing helper ──────────────────────────────────────────────────
//
// GET /v1/cost?period=<p> → the cost payload (per-test, defaults to one period
// fixture but can vary by period). POST /v1/cost/budget → the save mutation.
function wireApi(opts: {
  cost?: CostData | ((period: string) => CostData | Promise<CostData>)
  budget?: () => Promise<unknown>
} = {}) {
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    if (path === "/v1/cost/budget" && options?.method === "POST") {
      return (opts.budget ? opts.budget() : Promise.resolve({}))
    }
    if (path.startsWith("/v1/cost?period=")) {
      const period = path.split("=")[1]
      const c = opts.cost ?? costData()
      const resolved = typeof c === "function" ? c(period) : c
      return Promise.resolve(resolved)
    }
    return Promise.resolve({})
  })
}

// The two budget inputs are <input type="number"> siblings of their labels
// (the labels are NOT associated via for/id), so we locate them by their
// distinguishing `step` attribute: daily uses step="0.01", monthly step="1".
const dailyInput = () =>
  document.querySelector('input[step="0.01"]') as HTMLInputElement
const monthlyInput = () =>
  document.querySelector('input[step="1"]') as HTMLInputElement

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
      <MemoryRouter initialEntries={["/cost"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  const utils = render(<Cost />, { wrapper })
  return { client, ...utils }
}

beforeEach(() => {
  apiFetchMock.mockReset()
  localStorage.clear()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Loading + initial fetch ──────────────────────────────────────────────────

describe("Cost - loading", () => {
  it("shows the loading copy before the cost query resolves", () => {
    // A never-resolving cost fetch keeps the query pending.
    apiFetchMock.mockImplementation((path: string) => {
      if (path.startsWith("/v1/cost?period=")) return new Promise(() => {})
      return Promise.resolve({})
    })
    renderPage()
    expect(screen.getByText("Loading...")).toBeInTheDocument()
    // Heading still renders above the loading state.
    expect(screen.getByRole("heading", { name: /Cost Tracking/ })).toBeInTheDocument()
  })

  it("fetches the day period by default", async () => {
    renderPage()
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/cost?period=day"),
    )
  })
})

// ── Populated render ─────────────────────────────────────────────────────────

describe("Cost - populated", () => {
  it("renders the total card with formatted cost, call count, and summed tokens", async () => {
    wireApi({ cost: costData() })
    renderPage()
    // total_cost.toFixed(4)
    expect(await screen.findByText("$1.2345")).toBeInTheDocument()
    // call_count + (input + output).toLocaleString() → 15,400
    expect(screen.getByText(/42 calls/)).toBeInTheDocument()
    expect(screen.getByText(/15,400 tokens/)).toBeInTheDocument()
  })

  it("renders all three breakdown tables with their rows", async () => {
    wireApi({
      cost: costData({
        by_model: [{ model: "claude-opus", cost: 0.9, calls: 30 }],
        by_category: [{ category: "coding", cost: 0.4, calls: 12 }],
        by_assistant: [{ assistant: "octagon", cost: 0.6, calls: 20 }],
      }),
    })
    renderPage()

    expect(await screen.findByText("By Model")).toBeInTheDocument()
    expect(screen.getByText("By Category")).toBeInTheDocument()
    expect(screen.getByText("By Assistant")).toBeInTheDocument()

    // Each table contributes a distinct row label + formatted cost.
    expect(screen.getByText("claude-opus")).toBeInTheDocument()
    expect(screen.getByText("$0.9000")).toBeInTheDocument()
    expect(screen.getByText("coding")).toBeInTheDocument()
    expect(screen.getByText("$0.4000")).toBeInTheDocument()
    expect(screen.getByText("octagon")).toBeInTheDocument()
    expect(screen.getByText("$0.6000")).toBeInTheDocument()
  })

  it("tolerates a missing by_category field via the ?? [] branch", async () => {
    // Omit by_category entirely - the table header still renders, no rows.
    const data = costData()
    // @ts-expect-error - deliberately drop the field to exercise (by_category ?? [])
    delete data.by_category
    wireApi({ cost: data })
    renderPage()

    const categoryHeading = await screen.findByText("By Category")
    const categoryCard = categoryHeading.closest("div") as HTMLElement
    // No data rows (only the thead row) inside the category table body.
    expect(within(categoryCard).queryByText("coding")).not.toBeInTheDocument()
  })
})

// ── Budget bars (alert branches) ─────────────────────────────────────────────

describe("Cost - budget bars", () => {
  it("renders the normal green bar when under 75% and not exceeded", async () => {
    wireApi({
      cost: costData({
        alerts: {
          daily: { threshold: 10, current: 1, exceeded: false }, // 10% → green
          monthly: { threshold: 200, current: 20, exceeded: false }, // 10% → green
        },
      }),
    })
    renderPage()
    await screen.findByText("Budget")
    expect(document.querySelectorAll(".bg-green-500").length).toBeGreaterThan(0)
    expect(document.querySelector(".bg-yellow-500")).toBeNull()
    expect(document.querySelector(".bg-red-500")).toBeNull()
  })

  it("renders a yellow bar when over 75% but not exceeded", async () => {
    wireApi({
      cost: costData({
        alerts: {
          daily: { threshold: 10, current: 8, exceeded: false }, // 80% → yellow
          monthly: { threshold: 200, current: 20, exceeded: false }, // 10% → green
        },
      }),
    })
    renderPage()
    await screen.findByText("Budget")
    expect(document.querySelector(".bg-yellow-500")).not.toBeNull()
    expect(document.querySelector(".bg-green-500")).not.toBeNull()
  })

  it("renders a red bar and red current text when a budget is exceeded", async () => {
    wireApi({
      cost: costData({
        alerts: {
          daily: { threshold: 10, current: 15, exceeded: true }, // exceeded → red
          monthly: { threshold: 200, current: 50, exceeded: false }, // 25% → green
        },
      }),
    })
    renderPage()
    await screen.findByText("Budget")
    expect(document.querySelector(".bg-red-500")).not.toBeNull()
    // Exceeded daily current/threshold text rendered in red.
    const exceededText = screen.getByText("$15.0000 / $10.00")
    expect(exceededText.className).toContain("text-red-400")
  })
})

// ── Local-first savings card ─────────────────────────────────────────────────

describe("Cost - local-first savings", () => {
  it("hides the savings card when local_first_savings is absent", async () => {
    wireApi({ cost: costData() }) // fixture has no local_first_savings
    renderPage()
    await screen.findByText("By Model")
    expect(screen.queryByText(/Local routing saved/)).not.toBeInTheDocument()
  })

  it("hides the savings card when local_calls is zero", async () => {
    wireApi({
      cost: costData({
        local_first_savings: { amount: 0, local_calls: 0, unaudited_local_calls: 0 },
      }),
    })
    renderPage()
    await screen.findByText("By Model")
    expect(screen.queryByText(/Local routing saved/)).not.toBeInTheDocument()
  })

  it("shows the savings card with the period label and no unaudited line", async () => {
    wireApi({
      cost: costData({
        local_first_savings: { amount: 0.5, local_calls: 5, unaudited_local_calls: 0 },
      }),
    })
    renderPage()
    // amount.toFixed(4) + " this day" (period === "day", not "all")
    expect(await screen.findByText(/Local routing saved: \$0\.5000 this day/)).toBeInTheDocument()
    expect(screen.getByText(/5 calls served by the workstation/)).toBeInTheDocument()
    // No unaudited exclusion clause when unaudited_local_calls === 0.
    expect(screen.queryByText(/excluded \(no fallback configured\)/)).not.toBeInTheDocument()
  })

  it("pluralizes the unaudited line for more than one excluded call", async () => {
    wireApi({
      cost: costData({
        local_first_savings: { amount: 1.0, local_calls: 8, unaudited_local_calls: 3 },
      }),
    })
    renderPage()
    await screen.findByText(/Local routing saved/)
    expect(screen.getByText(/3 additional local calls excluded \(no fallback configured\)/)).toBeInTheDocument()
  })

  it("uses the singular 'call' for exactly one excluded call", async () => {
    wireApi({
      cost: costData({
        local_first_savings: { amount: 1.0, local_calls: 8, unaudited_local_calls: 1 },
      }),
    })
    renderPage()
    await screen.findByText(/Local routing saved/)
    expect(screen.getByText(/1 additional local call excluded \(no fallback configured\)/)).toBeInTheDocument()
  })
})

// ── Period tabs ──────────────────────────────────────────────────────────────

describe("Cost - period tabs", () => {
  it("re-keys the query and refetches with ?period=week when the week tab is clicked", async () => {
    const user = userEvent.setup()
    // Vary the total cost by period so the rendered change is observable.
    wireApi({
      cost: (period) =>
        period === "week"
          ? costData({ period: "week", total_cost: 7.7777 })
          : costData({ period: "day", total_cost: 1.2345 }),
    })
    renderPage()

    expect(await screen.findByText("$1.2345")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "week" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/cost?period=week"),
    )
    expect(await screen.findByText("$7.7777")).toBeInTheDocument()
    // The active week tab carries the active style.
    expect(screen.getByRole("button", { name: "week" }).className).toContain("bg-blue-600")
  })

  it("uses the 'lifetime' label in the savings card when the all period is selected", async () => {
    const user = userEvent.setup()
    wireApi({
      cost: (period) =>
        costData({
          period,
          local_first_savings: { amount: 2.5, local_calls: 10, unaudited_local_calls: 0 },
        }),
    })
    renderPage()
    await screen.findByText(/Local routing saved: \$2\.5000 this day/)

    await user.click(screen.getByRole("button", { name: "all" }))

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/cost?period=all"))
    expect(await screen.findByText(/Local routing saved: \$2\.5000 this lifetime/)).toBeInTheDocument()
  })
})

// ── Budget panel (inline, always visible) ────────────────────────────────────

describe("Cost - budget panel", () => {
  it("renders the daily + monthly budget inputs seeded from the thresholds, always visible", async () => {
    wireApi({
      cost: costData({
        alerts: {
          daily: { threshold: 10, current: 1, exceeded: false },
          monthly: { threshold: 200, current: 20, exceeded: false },
        },
      }),
    })
    renderPage()
    await screen.findByText("Budget")

    // No gear / expand step: the inputs are present immediately, seeded.
    expect(dailyInput().value).toBe("10")
    expect(monthlyInput().value).toBe("200")
  })

  it("disables Save until a budget value changes", async () => {
    const user = userEvent.setup()
    wireApi({ cost: costData() })
    renderPage()
    await screen.findByText("Budget")

    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
    await user.clear(dailyInput())
    await user.type(dailyInput(), "12.50")
    expect(screen.getByRole("button", { name: "Save" })).not.toBeDisabled()
  })

  it("saves edited budgets via POST with parsed floats and invalidates the cost query", async () => {
    const user = userEvent.setup()
    wireApi({ cost: costData() })
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")
    await screen.findByText("Budget")

    await user.clear(dailyInput())
    await user.type(dailyInput(), "12.50")
    await user.clear(monthlyInput())
    await user.type(monthlyInput(), "300")
    await user.click(screen.getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/cost/budget", {
        method: "POST",
        body: JSON.stringify({ daily: 12.5, monthly: 300 }),
      }),
    )
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["cost"] }),
    )
    // The panel stays put and confirms with a transient "Saved".
    await screen.findByRole("button", { name: "Saved" })
    expect(dailyInput()).toBeInTheDocument()
  })

  it("shows the saving state and re-enables after the save settles", async () => {
    const user = userEvent.setup()
    let resolveSave: (v: unknown) => void = () => {}
    wireApi({
      cost: costData(),
      budget: () => new Promise((res) => { resolveSave = res }),
    })
    renderPage()
    await screen.findByText("Budget")

    await user.clear(dailyInput())
    await user.type(dailyInput(), "5")
    await user.click(screen.getByRole("button", { name: "Save" }))

    // While the POST is in flight the button shows "Saving..." and is disabled.
    const savingBtn = await screen.findByRole("button", { name: "Saving..." })
    expect(savingBtn).toBeDisabled()

    resolveSave({})
    await screen.findByRole("button", { name: "Saved" })
  })

  it("swallows a failed save and re-enables Save", async () => {
    const user = userEvent.setup()
    wireApi({
      cost: costData(),
      budget: () => Promise.reject(new Error("HTTP 500")),
    })
    renderPage()
    await screen.findByText("Budget")

    await user.clear(dailyInput())
    await user.type(dailyInput(), "7")
    await user.click(screen.getByRole("button", { name: "Save" }))

    // The catch is silent; finally resets saving, so Save comes back enabled
    // (the input is still dirty) and the inputs stay visible.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).not.toBeDisabled(),
    )
    expect(dailyInput()).toBeInTheDocument()
  })

  it("re-seeds the inputs when the alerts change after a refetch", async () => {
    // The ["cost", "day"] query returns different thresholds on its 2nd call.
    // Invalidating it does a BACKGROUND refetch (prior data stays cached, so
    // the panel stays mounted), and the useEffect re-seeds from the new prop.
    let call = 0
    apiFetchMock.mockImplementation((path: string) => {
      if (path.startsWith("/v1/cost?period=")) {
        call += 1
        return Promise.resolve(
          call === 1
            ? costData()
            : costData({
                alerts: {
                  daily: { threshold: 25, current: 1, exceeded: false },
                  monthly: { threshold: 500, current: 20, exceeded: false },
                },
              }),
        )
      }
      return Promise.resolve({})
    })
    const { client } = renderPage()
    await screen.findByText("Budget")
    expect(dailyInput().value).toBe("10")

    await client.invalidateQueries({ queryKey: ["cost"] })
    await waitFor(() => expect(dailyInput()?.value).toBe("25"))
    expect(monthlyInput().value).toBe("500")
  })
})
