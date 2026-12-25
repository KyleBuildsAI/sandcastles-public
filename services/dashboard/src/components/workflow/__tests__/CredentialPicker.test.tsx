/**
 * CredentialPicker.tsx - credential dropdown over connected integrations.
 *
 * The component runs a single react-query query against apiFetch("/v1/integrations")
 * and renders one of three branches:
 *   - loading        → a "loading credentials…" span (Loader2 spinner)
 *   - empty/filtered  → an amber "No … credential connected" notice
 *   - populated       → a <select> with a placeholder option + one option per row
 *
 * Its only I/O seam is `apiFetch` (from ../../lib/api → "../../../lib/api" here),
 * which we mock; react-query is wrapped in a fresh, retry-disabled
 * QueryClientProvider per render. lucide-react icons render as inert SVGs, so we
 * render them for free coverage. We cover every branch:
 *   - isLoading span
 *   - empty list (kind="any" vs a specific kind → different copy)
 *   - kind filtering (provider-prefix match, case-insensitive, excludes others)
 *   - both response shapes ({ integrations: [...] } and a bare array) plus the
 *     data?.integrations ?? [] nullish fallthrough
 *   - the placeholder option copy for required vs optional
 *   - option label composition: account suffix, connected (no suffix) vs a
 *     non-connected status suffix
 *   - required border styling toggling on empty/filled value
 *   - the onChange callback firing with the selected id
 *   - the CredentialIndicator export
 *
 * Vitest + @testing-library/react in jsdom (vitest.config.ts). Extensionless
 * imports match the project idiom.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { createElement, type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"

// ── apiFetch mock - the component's only I/O seam ───────────────────────────
vi.mock("../../../lib/api", () => ({
  apiFetch: vi.fn(),
}))
import { apiFetch } from "../../../lib/api"
const apiFetchMock = apiFetch as unknown as Mock

import { CredentialPicker, CredentialIndicator } from "../CredentialPicker"

// ── Fixtures ────────────────────────────────────────────────────────────────

interface IntegrationRow {
  id: string
  provider: string
  status: string
  account?: string | null
}

function row(over: Partial<IntegrationRow> = {}): IntegrationRow {
  return {
    id: "i1",
    provider: "gmail",
    status: "connected",
    account: "alex@example.com",
    ...over,
  }
}

// ── Provider wrapper: a fresh, retry-disabled QueryClient per render ─────────

function makeWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0 },
    },
  })
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children)
  return { queryClient, wrapper }
}

type PickerProps = Parameters<typeof CredentialPicker>[0]

function renderPicker(over: Partial<PickerProps> = {}) {
  const onChange = (over.onChange ?? vi.fn()) as Mock
  const { wrapper, queryClient } = makeWrapper()
  const props: PickerProps = {
    value: "",
    onChange,
    kind: "any",
    ...over,
  }
  const utils = render(<CredentialPicker {...props} />, { wrapper })
  return { ...utils, onChange, queryClient }
}

beforeEach(() => {
  apiFetchMock.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Query wiring ─────────────────────────────────────────────────────────────

describe("CredentialPicker - query wiring", () => {
  it("fetches the integrations endpoint exactly once", async () => {
    apiFetchMock.mockResolvedValue({ integrations: [row()] })

    renderPicker({ kind: "gmail" })

    await waitFor(() => expect(screen.getByRole("combobox")).toBeInTheDocument())
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/integrations")
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
  })
})

// ── Loading branch ───────────────────────────────────────────────────────────

describe("CredentialPicker - loading", () => {
  it("renders the loading span while the query is pending", () => {
    // A never-resolving promise keeps the query in its loading state.
    apiFetchMock.mockReturnValue(new Promise(() => {}))

    renderPicker({ kind: "gmail" })

    expect(screen.getByText(/loading credentials/i)).toBeInTheDocument()
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument()
  })
})

// ── Empty / no-match branch ─────────────────────────────────────────────────

describe("CredentialPicker - empty notice", () => {
  it("shows a generic notice with no kind word when kind='any' and the list is empty", async () => {
    apiFetchMock.mockResolvedValue({ integrations: [] })

    renderPicker({ kind: "any" })

    const notice = await screen.findByText(/credential connected/i)
    // kind === "any" → no kind word before "credential".
    expect(notice).toHaveTextContent("No credential connected. Visit /integrations to add one.")
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument()
  })

  it("includes the kind word when a specific kind yields no matches", async () => {
    // List has a gmail row, but the picker is filtering for calendar → empty.
    apiFetchMock.mockResolvedValue({ integrations: [row({ provider: "gmail" })] })

    renderPicker({ kind: "calendar" })

    const notice = await screen.findByText(/credential connected/i)
    expect(notice).toHaveTextContent("No calendar credential connected. Visit /integrations to add one.")
  })

  it("treats a nullish payload (data?.integrations ?? []) as an empty list", async () => {
    // apiFetch resolves to null → data?.integrations is undefined → [] fallback.
    apiFetchMock.mockResolvedValue(null)

    renderPicker({ kind: "gmail" })

    expect(await screen.findByText(/No gmail credential connected/i)).toBeInTheDocument()
  })

  it("treats a payload object missing .integrations as an empty list", async () => {
    apiFetchMock.mockResolvedValue({})

    renderPicker({ kind: "any" })

    expect(await screen.findByText(/No credential connected/i)).toBeInTheDocument()
  })
})

// ── Populated branch + response-shape handling ──────────────────────────────

describe("CredentialPicker - populated select", () => {
  it("renders an option per row from the { integrations: [...] } shape", async () => {
    apiFetchMock.mockResolvedValue({
      integrations: [
        row({ id: "g1", provider: "gmail", account: "a@x.com" }),
        row({ id: "g2", provider: "gmail", account: "b@x.com" }),
      ],
    })

    renderPicker({ kind: "gmail" })

    const select = await screen.findByRole("combobox")
    // placeholder + 2 rows.
    expect(within(select).getAllByRole("option")).toHaveLength(3)
    expect(within(select).getByRole("option", { name: /a@x\.com/ })).toBeInTheDocument()
    expect(within(select).getByRole("option", { name: /b@x\.com/ })).toBeInTheDocument()
  })

  it("accepts a bare-array response shape (Array.isArray branch)", async () => {
    apiFetchMock.mockResolvedValue([row({ id: "g1", provider: "gmail" })])

    renderPicker({ kind: "gmail" })

    const select = await screen.findByRole("combobox")
    expect(within(select).getAllByRole("option")).toHaveLength(2)
  })

  it("kind='any' shows every provider without filtering", async () => {
    apiFetchMock.mockResolvedValue([
      row({ id: "g1", provider: "gmail" }),
      row({ id: "d1", provider: "discord", account: null }),
      row({ id: "t1", provider: "telegram", account: null }),
    ])

    renderPicker({ kind: "any" })

    const select = await screen.findByRole("combobox")
    // placeholder + 3 rows, no filtering applied.
    expect(within(select).getAllByRole("option")).toHaveLength(4)
  })

  it("filters to the matching provider prefix and excludes others (case-insensitive)", async () => {
    apiFetchMock.mockResolvedValue([
      row({ id: "g1", provider: "Gmail", account: "cap@x.com" }), // capitalised → matches "gmail"
      row({ id: "c1", provider: "calendar", account: "cal@x.com" }),
      row({ id: "d1", provider: "discord", account: null }),
    ])

    renderPicker({ kind: "gmail" })

    const select = await screen.findByRole("combobox")
    // placeholder + only the Gmail row.
    expect(within(select).getAllByRole("option")).toHaveLength(2)
    expect(within(select).getByRole("option", { name: /cap@x\.com/ })).toBeInTheDocument()
    expect(within(select).queryByRole("option", { name: /cal@x\.com/ })).not.toBeInTheDocument()
  })
})

// ── Placeholder option copy (required vs optional) ──────────────────────────

describe("CredentialPicker - placeholder copy", () => {
  it("shows the '(optional)' placeholder when required is falsy", async () => {
    apiFetchMock.mockResolvedValue([row({ provider: "gmail" })])

    renderPicker({ kind: "gmail" })

    expect(await screen.findByRole("option", { name: /- select credential \(optional\) -/ })).toBeInTheDocument()
  })

  it("omits '(optional)' from the placeholder when required is true", async () => {
    apiFetchMock.mockResolvedValue([row({ provider: "gmail" })])

    renderPicker({ kind: "gmail", required: true })

    const placeholder = await screen.findByRole("option", { name: /- select credential -/ })
    expect(placeholder).toBeInTheDocument()
    expect(screen.queryByRole("option", { name: /\(optional\)/ })).not.toBeInTheDocument()
  })
})

// ── Option label composition (account + status suffixes) ────────────────────

describe("CredentialPicker - option labels", () => {
  it("appends the account with a separator when present", async () => {
    apiFetchMock.mockResolvedValue([row({ id: "g1", provider: "gmail", account: "alex@x.com", status: "connected" })])

    renderPicker({ kind: "gmail" })

    const option = await screen.findByRole("option", { name: /gmail · alex@x\.com/ })
    expect(option).toBeInTheDocument()
  })

  it("omits the account separator when account is null", async () => {
    apiFetchMock.mockResolvedValue([row({ id: "d1", provider: "discord", account: null, status: "connected" })])

    renderPicker({ kind: "discord" })

    const select = await screen.findByRole("combobox")
    const option = within(select).getByRole("option", { name: /discord/ })
    // No " · " separator and no status suffix for a connected account.
    expect(option.textContent).not.toContain("·")
    expect(option.textContent).not.toContain("(")
  })

  it("appends a parenthesised status suffix when the row is not connected", async () => {
    apiFetchMock.mockResolvedValue([
      row({ id: "g1", provider: "gmail", account: "stale@x.com", status: "expired" }),
    ])

    renderPicker({ kind: "gmail" })

    const option = await screen.findByRole("option", { name: /\(expired\)/ })
    expect(option).toHaveTextContent("gmail · stale@x.com (expired)")
  })

  it("adds no status suffix for a connected row", async () => {
    apiFetchMock.mockResolvedValue([
      row({ id: "g1", provider: "gmail", account: "ok@x.com", status: "connected" }),
    ])

    renderPicker({ kind: "gmail" })

    const option = await screen.findByRole("option", { name: /ok@x\.com/ })
    expect(option.textContent).not.toContain("(connected)")
  })
})

// ── Required border styling ─────────────────────────────────────────────────

describe("CredentialPicker - required styling", () => {
  it("applies the red border when required and the value is empty", async () => {
    apiFetchMock.mockResolvedValue([row({ provider: "gmail" })])

    renderPicker({ kind: "gmail", required: true, value: "" })

    const select = await screen.findByRole("combobox")
    expect(select.className).toContain("border-red-500/60")
    expect(select.className).not.toContain("border-zinc-700")
  })

  it("uses the neutral border when required but a value is selected", async () => {
    apiFetchMock.mockResolvedValue([row({ id: "g1", provider: "gmail" })])

    renderPicker({ kind: "gmail", required: true, value: "g1" })

    const select = await screen.findByRole("combobox")
    expect(select.className).toContain("border-zinc-700")
    expect(select.className).not.toContain("border-red-500/60")
  })

  it("uses the neutral border when not required and the value is empty", async () => {
    apiFetchMock.mockResolvedValue([row({ provider: "gmail" })])

    renderPicker({ kind: "gmail", value: "" })

    const select = await screen.findByRole("combobox")
    expect(select.className).toContain("border-zinc-700")
    expect(select.className).not.toContain("border-red-500/60")
  })
})

// ── Selection / onChange ─────────────────────────────────────────────────────

describe("CredentialPicker - selection", () => {
  it("reflects the controlled value on the select element", async () => {
    apiFetchMock.mockResolvedValue([
      row({ id: "g1", provider: "gmail", account: "a@x.com" }),
      row({ id: "g2", provider: "gmail", account: "b@x.com" }),
    ])

    renderPicker({ kind: "gmail", value: "g2" })

    const select = (await screen.findByRole("combobox")) as HTMLSelectElement
    expect(select.value).toBe("g2")
  })

  it("fires onChange with the chosen row id when the user picks an option", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue([
      row({ id: "g1", provider: "gmail", account: "a@x.com" }),
      row({ id: "g2", provider: "gmail", account: "b@x.com" }),
    ])

    const { onChange } = renderPicker({ kind: "gmail", value: "" })

    const select = (await screen.findByRole("combobox")) as HTMLSelectElement
    await user.selectOptions(select, "g2")

    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onChange).toHaveBeenCalledWith("g2")
  })

  it("fires onChange with an empty string when the placeholder is reselected", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue([row({ id: "g1", provider: "gmail", account: "a@x.com" })])

    const { onChange } = renderPicker({ kind: "gmail", value: "g1" })

    const select = (await screen.findByRole("combobox")) as HTMLSelectElement
    await user.selectOptions(select, "")

    expect(onChange).toHaveBeenCalledWith("")
  })
})

// ── CredentialIndicator export ───────────────────────────────────────────────

describe("CredentialIndicator", () => {
  it("renders an inline lock icon as an svg", () => {
    const { container } = render(<CredentialIndicator />)
    const svg = container.querySelector("svg")
    expect(svg).toBeInTheDocument()
    expect(svg?.classList.contains("text-zinc-500")).toBe(true)
    expect(svg?.classList.contains("inline-block")).toBe(true)
  })
})
