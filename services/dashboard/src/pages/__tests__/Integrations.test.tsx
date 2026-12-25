/**
 * Integrations - page coverage.
 *
 * The page lists each integration returned by GET /v1/integrations and, per
 * card, renders:
 *   - a status icon + "Connected" / "Not Configured" badge,
 *   - for CONNECTED integrations: a details block (excluding the "reason" key)
 *     with sensitive values (email/token/password/key/secret/address) masked
 *     behind an Eye/EyeOff toggle,
 *   - for UNCONFIGURED integrations: a collapsible "Setup Instructions" block
 *     whose copy differs for google_calendar vs. everything else (gmail),
 *   - a row of tool toggle buttons, each POSTing to
 *     /v1/tools/<name>/<enable|disable> and invalidating the integrations query.
 *
 * The page's only I/O seam is `apiFetch` from "../lib/api" (so "../../lib/api"
 * from this __tests__ folder). We mock it and route by path. There is no
 * react-router usage, but we still wrap in a MemoryRouter alongside a fresh,
 * retry-disabled QueryClientProvider to mirror the app shell and keep the tree
 * resilient to any future <Link>/router reads.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention.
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
import Integrations from "../Integrations"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface Integration {
  service: string
  display_name: string
  status: string
  details: Record<string, string>
  tools: Array<{ name: string; enabled: boolean }>
}

function calendarConnected(over: Partial<Integration> = {}): Integration {
  return {
    service: "google_calendar",
    display_name: "Google Calendar",
    status: "connected",
    details: {
      account_email: "alex@example.com",
      calendar: "Primary",
      reason: "should be filtered out",
    },
    tools: [
      { name: "calendar_list_events", enabled: true },
      { name: "calendar_create_event", enabled: false },
    ],
    ...over,
  }
}

function gmailUnconfigured(over: Partial<Integration> = {}): Integration {
  return {
    service: "gmail",
    display_name: "Gmail",
    status: "not_configured",
    details: {},
    tools: [{ name: "gmail_send", enabled: false }],
    ...over,
  }
}

/** Route apiFetch: GET /v1/integrations returns the supplied list; every other
 *  path (the tool-toggle POSTs) resolves so the mutation's onSuccess fires. */
function wireApi(integrations: Integration[] | (() => Promise<unknown>)) {
  apiFetchMock.mockImplementation((path: string) => {
    if (path === "/v1/integrations") {
      return typeof integrations === "function"
        ? integrations()
        : Promise.resolve({ integrations })
    }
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
      <MemoryRouter initialEntries={["/integrations"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  return { client, ...render(<Integrations />, { wrapper }) }
}

// A card is the bordered container; locate one by the integration display name.
function cardFor(displayName: string): HTMLElement {
  return screen.getByText(displayName).closest("div.p-5") as HTMLElement
}

beforeEach(() => {
  apiFetchMock.mockReset()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Heading + loading / empty ────────────────────────────────────────────────

describe("Integrations - shell & empty states", () => {
  it("renders the heading immediately, before any data resolves", () => {
    // A never-resolving query keeps data undefined: only the heading renders.
    wireApi(() => new Promise<never>(() => {}))
    renderPage()
    expect(screen.getByRole("heading", { name: "Integrations" })).toBeInTheDocument()
    // No integration cards while the query is pending.
    expect(document.querySelector("div.p-5")).toBeNull()
  })

  it("renders just the heading when the API returns an empty list", async () => {
    wireApi([])
    renderPage()
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/integrations"),
    )
    expect(screen.getByRole("heading", { name: "Integrations" })).toBeInTheDocument()
    expect(document.querySelector("div.p-5")).toBeNull()
  })

  it("renders only the heading when the query errors (data stays undefined)", async () => {
    wireApi(() => Promise.reject(new Error("HTTP 500")))
    renderPage()
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/integrations"),
    )
    // Error → data?.integrations ?? [] → no cards, heading still present.
    expect(screen.getByRole("heading", { name: "Integrations" })).toBeInTheDocument()
    expect(document.querySelector("div.p-5")).toBeNull()
  })
})

// ── Connected integration: status badge + details masking ────────────────────

describe("Integrations - connected card details", () => {
  it("renders the connected badge and the non-reason detail keys", async () => {
    wireApi([calendarConnected()])
    renderPage()

    const card = within(await screen.findByText("Google Calendar").then(() => cardFor("Google Calendar")))
    expect(card.getByText("Connected")).toBeInTheDocument()
    // Non-sensitive detail "calendar: Primary" renders in full.
    expect(card.getByText("calendar:")).toBeInTheDocument()
    expect(card.getByText("Primary")).toBeInTheDocument()
    // The "reason" key is filtered out of the details block.
    expect(card.queryByText("reason:")).not.toBeInTheDocument()
    expect(card.queryByText("should be filtered out")).not.toBeInTheDocument()
    // Connected card has no "Setup Instructions" affordance.
    expect(card.queryByText("Setup Instructions")).not.toBeInTheDocument()
  })

  it("masks sensitive detail values and reveals/hides them via the eye toggle", async () => {
    const user = userEvent.setup()
    wireApi([calendarConnected()])
    renderPage()

    const card = cardFor(await screen.findByText("Google Calendar").then(() => "Google Calendar"))
    const scoped = within(card)

    // account_email matches isSensitive → masked dots, raw value hidden.
    expect(scoped.getByText("account_email:")).toBeInTheDocument()
    expect(scoped.getByText("••••••••")).toBeInTheDocument()
    expect(scoped.queryByText("alex@example.com")).not.toBeInTheDocument()

    // The reveal toggle is titled "Show" while masked.
    const showBtn = scoped.getByRole("button", { name: "Show" })
    await user.click(showBtn)

    // Revealed: raw value shown, dots gone, toggle now titled "Hide".
    expect(scoped.getByText("alex@example.com")).toBeInTheDocument()
    expect(scoped.queryByText("••••••••")).not.toBeInTheDocument()
    const hideBtn = scoped.getByRole("button", { name: "Hide" })
    expect(hideBtn).toBeInTheDocument()

    // Toggling back re-masks the value.
    await user.click(hideBtn)
    expect(scoped.getByText("••••••••")).toBeInTheDocument()
    expect(scoped.queryByText("alex@example.com")).not.toBeInTheDocument()
  })

  it("does not render an eye toggle for non-sensitive details", async () => {
    wireApi([
      calendarConnected({
        details: { calendar: "Primary" },
        tools: [],
      }),
    ])
    renderPage()

    const card = cardFor(await screen.findByText("Google Calendar").then(() => "Google Calendar"))
    expect(within(card).getByText("Primary")).toBeInTheDocument()
    // No reveal/hide control because no key is sensitive.
    expect(within(card).queryByRole("button", { name: "Show" })).not.toBeInTheDocument()
    expect(within(card).queryByRole("button", { name: "Hide" })).not.toBeInTheDocument()
  })
})

// ── Unconfigured integration: setup instructions toggle ──────────────────────

describe("Integrations - unconfigured setup instructions", () => {
  it("renders the not-configured badge and a collapsed setup block", async () => {
    wireApi([gmailUnconfigured()])
    renderPage()

    const card = cardFor(await screen.findByText("Gmail").then(() => "Gmail"))
    const scoped = within(card)
    expect(scoped.getByText("Not Configured")).toBeInTheDocument()
    expect(scoped.getByText("Setup Instructions")).toBeInTheDocument()
    // Collapsed by default → no step list rendered (no <ol>/<li>).
    expect(card.querySelector("ol")).toBeNull()
    // No connected details block on an unconfigured card.
    expect(scoped.queryByText("••••••••")).not.toBeInTheDocument()
  })

  it("expands and collapses the gmail setup steps on click", async () => {
    const user = userEvent.setup()
    wireApi([gmailUnconfigured()])
    renderPage()

    const card = cardFor(await screen.findByText("Gmail").then(() => "Gmail"))

    await user.click(within(card).getByText("Setup Instructions"))

    // Gmail-specific copy appears once expanded.
    expect(within(card).getByText(/Enable 2-Step Verification/)).toBeInTheDocument()
    expect(within(card).getByText(/myaccount\.google\.com\/apppasswords/)).toBeInTheDocument()
    expect(card.querySelector("ol")).not.toBeNull()
    // It should NOT show the calendar-specific copy.
    expect(within(card).queryByText(/Google Cloud Console/)).not.toBeInTheDocument()

    // Clicking again collapses it back.
    await user.click(within(card).getByText("Setup Instructions"))
    expect(within(card).queryByText(/Enable 2-Step Verification/)).not.toBeInTheDocument()
    expect(card.querySelector("ol")).toBeNull()
  })

  it("renders the google_calendar-specific setup copy for an unconfigured calendar", async () => {
    const user = userEvent.setup()
    wireApi([
      gmailUnconfigured({
        service: "google_calendar",
        display_name: "Google Calendar",
        status: "not_configured",
        tools: [],
      }),
    ])
    renderPage()

    const card = cardFor(await screen.findByText("Google Calendar").then(() => "Google Calendar"))
    await user.click(within(card).getByText("Setup Instructions"))

    expect(within(card).getByText(/Google Cloud Console/)).toBeInTheDocument()
    expect(within(card).getByText(/service-account\.json/)).toBeInTheDocument()
    // Not the gmail branch.
    expect(within(card).queryByText(/Enable 2-Step Verification/)).not.toBeInTheDocument()
  })
})

// ── Tool toggle mutation ─────────────────────────────────────────────────────

describe("Integrations - tool toggles", () => {
  it("POSTs to the disable endpoint when toggling an enabled tool", async () => {
    const user = userEvent.setup()
    wireApi([calendarConnected()])
    renderPage()

    const card = cardFor(await screen.findByText("Google Calendar").then(() => "Google Calendar"))
    // calendar_list_events is enabled → clicking it should call .../disable.
    await user.click(within(card).getByRole("button", { name: /calendar_list_events/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/tools/calendar_list_events/disable",
        { method: "POST" },
      ),
    )
  })

  it("POSTs to the enable endpoint when toggling a disabled tool", async () => {
    const user = userEvent.setup()
    wireApi([calendarConnected()])
    renderPage()

    const card = cardFor(await screen.findByText("Google Calendar").then(() => "Google Calendar"))
    // calendar_create_event is disabled → clicking it should call .../enable.
    await user.click(within(card).getByRole("button", { name: /calendar_create_event/ }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/tools/calendar_create_event/enable",
        { method: "POST" },
      ),
    )
  })

  it("invalidates the integrations query on a successful toggle, refetching the list", async () => {
    const user = userEvent.setup()
    wireApi([gmailUnconfigured()])
    const { client } = renderPage()
    const invalidateSpy = vi.spyOn(client, "invalidateQueries")

    const card = cardFor(await screen.findByText("Gmail").then(() => "Gmail"))
    const fetchesBefore = apiFetchMock.mock.calls.length

    await user.click(within(card).getByRole("button", { name: /gmail_send/ }))

    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["integrations"] }),
    )
    // The invalidation drives a refetch of /v1/integrations.
    await waitFor(() =>
      expect(apiFetchMock.mock.calls.length).toBeGreaterThan(fetchesBefore + 1),
    )
  })
})

// ── Multiple integrations together ───────────────────────────────────────────

describe("Integrations - multiple cards", () => {
  it("renders one card per integration with the correct per-status branch", async () => {
    wireApi([calendarConnected(), gmailUnconfigured()])
    renderPage()

    await screen.findByText("Google Calendar")
    await screen.findByText("Gmail")

    // Exactly two cards.
    expect(document.querySelectorAll("div.p-5")).toHaveLength(2)

    const calCard = within(cardFor("Google Calendar"))
    const gmailCard = within(cardFor("Gmail"))

    // Connected branch on the calendar card; unconfigured branch on gmail.
    expect(calCard.getByText("Connected")).toBeInTheDocument()
    expect(calCard.queryByText("Setup Instructions")).not.toBeInTheDocument()
    expect(gmailCard.getByText("Not Configured")).toBeInTheDocument()
    expect(gmailCard.getByText("Setup Instructions")).toBeInTheDocument()

    // Each card carries its own tool buttons.
    expect(calCard.getByRole("button", { name: /calendar_list_events/ })).toBeInTheDocument()
    expect(gmailCard.getByRole("button", { name: /gmail_send/ })).toBeInTheDocument()
  })
})
