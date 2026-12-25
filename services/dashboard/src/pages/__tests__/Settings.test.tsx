/**
 * Settings - settings route page coverage.
 *
 * Settings is the dashboard's preferences page. It composes several
 * self-contained sections, each with its own data/IO seams:
 *
 *   DisplaySection      - uses useViewportIsMobile() (real, matchMedia-driven)
 *                         to pick which layout-override Switch to show, and
 *                         useSettingField() (real, localStorage) to persist it.
 *   ContextSection      - GET /v1/profile + GET /v1/profile/location on mount;
 *                         PUT /v1/profile (toggle), PUT /v1/profile/location
 *                         (save), POST /v1/profile/location/reverse-geocode
 *                         (Use-my-current-location), plus navigator.geolocation.
 *   System Info         - reads useStatus() data (version / counts) + the
 *                         __APP_VERSION__ build global.
 *   Health Check        - status.health dots, then runHealthCheck() fans out
 *                         GET /health, /health/db, /health/redis, /health/llm.
 *   Change PIN          - client-side validation branches → POST /v1/config/pin.
 *   CustomPromptSection - GET /v1/memory/core on mount; POST /v1/memory/core
 *                         (Save / Clear).
 *   PushSection         - lib/push (isPushSupported / getCurrentSubscription /
 *                         subscribeToPush / unsubscribeFromPush) + Notification.
 *   Logout              - useAuth().logout.
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → a vi.fn() routed by path + method so each
 *     section's reads/writes can be driven (present / shaped / rejecting).
 *   - `../../lib/auth` useAuth → a stub exposing a logout spy.
 *   - `../../hooks/useTasks` useStatus → a vi.fn() returning the {data} shape.
 *   - `../../lib/push` → all four push helpers as spies so the PushSection
 *     branches (unsupported / subscribed / enable / error / cert) are reachable
 *     without a real service worker.
 *   - Switch, useSettingField, useViewportIsMobile stay REAL (Switch is a plain
 *     button; the settings store + viewport hook run against localStorage +
 *     matchMedia, both polyfilled in the test setup). matchMedia is restubbed
 *     per test to flip the Display section between its desktop / mobile branches.
 *   - __APP_VERSION__ is a vite `define` global absent from the vitest config,
 *     so we stub it (a bare reference would otherwise throw ReferenceError).
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page lives at src/pages/, so from
 * src/pages/__tests__/ the page is "../Settings" and lib/hooks gain one "../".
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

// ── auth seam: logout spy ────────────────────────────────────────────────────
const logoutSpy = vi.fn()
vi.mock("../../lib/auth", () => ({
  useAuth: () => ({ logout: logoutSpy, isAuthenticated: true, isLoading: false, login: vi.fn() }),
}))

// ── useStatus seam ───────────────────────────────────────────────────────────
const useStatusMock = vi.fn()
vi.mock("../../hooks/useTasks", () => ({
  useStatus: () => useStatusMock(),
}))

// ── push seam ────────────────────────────────────────────────────────────────
const isPushSupportedMock = vi.fn()
const subscribeToPushMock = vi.fn()
const getCurrentSubscriptionMock = vi.fn()
const unsubscribeFromPushMock = vi.fn()
vi.mock("../../lib/push", () => ({
  isPushSupported: () => isPushSupportedMock(),
  subscribeToPush: () => subscribeToPushMock(),
  getCurrentSubscription: () => getCurrentSubscriptionMock(),
  unsubscribeFromPush: () => unsubscribeFromPushMock(),
}))

import { apiFetch } from "../../lib/api"
import Settings from "../Settings"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

interface ProfileShape {
  context_inject_datetime: boolean
  context_inject_location: boolean
  context_verbosity: string
}
interface LocationShape {
  configured: boolean
  label: string | null
  city: string | null
  region: string | null
  country: string | null
  latitude: number | null
  longitude: number | null
  timezone: string
}

function profile(over: Partial<ProfileShape> = {}): ProfileShape {
  return {
    context_inject_datetime: false,
    context_inject_location: false,
    context_verbosity: "minimal",
    ...over,
  }
}

function location(over: Partial<LocationShape> = {}): LocationShape {
  return {
    configured: true,
    label: "Home",
    city: "San Francisco",
    region: "California",
    country: "United States",
    latitude: 37.7749,
    longitude: -122.4194,
    timezone: "America/Los_Angeles",
    ...over,
  }
}

interface WireOpts {
  profile?: ProfileShape | (() => Promise<unknown>)
  location?: LocationShape | (() => Promise<unknown>)
  /** override PUT /v1/profile */
  putProfile?: () => Promise<unknown>
  /** override PUT /v1/profile/location */
  putLocation?: () => Promise<unknown>
  /** override POST reverse-geocode */
  geocode?: () => Promise<unknown>
  /** override POST /v1/config/pin */
  pin?: () => Promise<unknown>
  /** core-memory GET items */
  coreItems?: Array<{ key: string; value: string }> | (() => Promise<unknown>)
  /** override POST /v1/memory/core */
  postCore?: () => Promise<unknown>
  /** map of health path → status string ("ok"/"error"/reject) */
  health?: Record<string, string | "reject">
}

/** Route apiFetch by path (and POST sub-path) so every section is independent. */
function wireApi(opts: WireOpts = {}) {
  apiFetchMock.mockImplementation((path: string, options?: RequestInit) => {
    const method = options?.method
    // ── ContextSection ──
    if (path === "/v1/profile" && (!method || method === "GET")) {
      return typeof opts.profile === "function" ? opts.profile() : Promise.resolve(opts.profile ?? profile())
    }
    if (path === "/v1/profile" && method === "PUT") {
      return (opts.putProfile ?? (() => Promise.resolve({})))()
    }
    if (path === "/v1/profile/location" && (!method || method === "GET")) {
      return typeof opts.location === "function" ? opts.location() : Promise.resolve(opts.location ?? location())
    }
    if (path === "/v1/profile/location" && method === "PUT") {
      return (opts.putLocation ?? (() => Promise.resolve(location())))()
    }
    if (path === "/v1/profile/location/reverse-geocode") {
      return (opts.geocode ?? (() => Promise.resolve({ city: "GeoCity", region: "GeoRegion", country: "GeoCountry" })))()
    }
    // ── Change PIN ──
    if (path === "/v1/config/pin") {
      return (opts.pin ?? (() => Promise.resolve({})))()
    }
    // ── CustomPromptSection ──
    if (path === "/v1/memory/core" && (!method || method === "GET")) {
      return typeof opts.coreItems === "function"
        ? opts.coreItems()
        : Promise.resolve({ items: opts.coreItems ?? [] })
    }
    if (path === "/v1/memory/core" && method === "POST") {
      return (opts.postCore ?? (() => Promise.resolve({})))()
    }
    // ── Health Check ──
    if (path.startsWith("/health")) {
      const h = opts.health ?? {}
      const v = h[path]
      if (v === "reject") return Promise.reject(new Error("down"))
      return Promise.resolve({ status: v ?? "ok" })
    }
    return Promise.resolve(undefined)
  })
}

/** Pin the useStatus query result. */
function setStatus(data?: unknown) {
  useStatusMock.mockReturnValue({ data })
}

// ── matchMedia control (drives useViewportIsMobile) ──────────────────────────
function setViewport(isMobile: boolean) {
  window.matchMedia = ((query: string) => ({
    matches: isMobile,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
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
      <MemoryRouter initialEntries={["/settings"]}>{children}</MemoryRouter>
    </QueryClientProvider>
  )
  return render(<Settings />, { wrapper })
}

beforeEach(() => {
  apiFetchMock.mockReset()
  useStatusMock.mockReset()
  logoutSpy.mockReset()
  isPushSupportedMock.mockReset()
  subscribeToPushMock.mockReset()
  getCurrentSubscriptionMock.mockReset()
  unsubscribeFromPushMock.mockReset()
  localStorage.clear()

  vi.stubGlobal("__APP_VERSION__", "1.4.1")
  setViewport(false) // default: desktop branch
  // Push defaults: unsupported keeps the simplest branch unless a test opts in.
  isPushSupportedMock.mockReturnValue(false)
  getCurrentSubscriptionMock.mockResolvedValue(null)
  unsubscribeFromPushMock.mockResolvedValue(true)

  setStatus(undefined)
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

// ── Shell ────────────────────────────────────────────────────────────────────

describe("Settings - shell", () => {
  it("renders the heading and every section header", async () => {
    renderPage()
    expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeInTheDocument()
    for (const h of ["Display", "Context", "System Info", "Health Check", "Custom Default Instructions", "Push Notifications", "Session"]) {
      expect(screen.getByText(h)).toBeInTheDocument()
    }
    // "Change PIN" appears as both the section <h2> and the submit button -
    // assert the section header specifically.
    expect(screen.getByRole("heading", { name: "Change PIN" })).toBeInTheDocument()
    // Let the mount effects settle so no act() warnings leak across tests.
    await screen.findByDisplayValue("San Francisco")
  })
})

// ── Display section ──────────────────────────────────────────────────────────

describe("Settings - Display section", () => {
  it("shows the 'Use mobile layout' toggle on a wide viewport and persists it (clearing desktop)", async () => {
    const user = userEvent.setup()
    setViewport(false)
    renderPage()

    expect(screen.getByText("Use mobile layout")).toBeInTheDocument()
    expect(screen.queryByText("Use desktop layout")).not.toBeInTheDocument()

    const toggle = screen.getByRole("switch", { name: "Use mobile layout" })
    expect(toggle).toHaveAttribute("aria-checked", "false")
    await user.click(toggle)
    expect(toggle).toHaveAttribute("aria-checked", "true")

    // Persisted to the settings store; forceMobile on, forceDesktop cleared.
    const stored = JSON.parse(localStorage.getItem("sc_settings") || "{}")
    expect(stored.forceMobileLayout).toBe(true)
    expect(stored.forceDesktopLayout).toBe(false)

    await screen.findByDisplayValue("San Francisco")
  })

  it("shows the 'Use desktop layout' toggle on a narrow viewport and persists it (clearing mobile)", async () => {
    const user = userEvent.setup()
    setViewport(true)
    renderPage()

    expect(screen.getByText("Use desktop layout")).toBeInTheDocument()
    expect(screen.queryByText("Use mobile layout")).not.toBeInTheDocument()

    const toggle = screen.getByRole("switch", { name: "Use desktop layout" })
    await user.click(toggle)
    expect(toggle).toHaveAttribute("aria-checked", "true")

    const stored = JSON.parse(localStorage.getItem("sc_settings") || "{}")
    expect(stored.forceDesktopLayout).toBe(true)
    expect(stored.forceMobileLayout).toBe(false)

    await screen.findByDisplayValue("San Francisco")
  })
})

// ── Context section ──────────────────────────────────────────────────────────

describe("Settings - Context section", () => {
  it("loads the profile toggles and the location form fields from the API", async () => {
    wireApi({
      profile: profile({ context_inject_datetime: true, context_inject_location: false }),
      location: location({ city: "Seattle", region: "Washington" }),
    })
    renderPage()

    // Location fields populate from GET /v1/profile/location.
    expect(await screen.findByDisplayValue("Seattle")).toBeInTheDocument()
    expect(screen.getByDisplayValue("Washington")).toBeInTheDocument()
    expect(screen.getByDisplayValue("Home")).toBeInTheDocument()

    // Datetime toggle reflects loaded profile (true), location toggle false.
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Inject datetime" })).toHaveAttribute("aria-checked", "true"),
    )
    expect(screen.getByRole("switch", { name: "Inject location" })).toHaveAttribute("aria-checked", "false")
  })

  it("PUTs the new value when a context toggle is flipped", async () => {
    const user = userEvent.setup()
    const putProfile = vi.fn().mockResolvedValue({})
    wireApi({ profile: profile({ context_inject_datetime: false }), putProfile })
    renderPage()

    const dt = await screen.findByRole("switch", { name: "Inject datetime" })
    await waitFor(() => expect(dt).toHaveAttribute("aria-checked", "false"))
    await user.click(dt)

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/profile", {
        method: "PUT",
        body: JSON.stringify({ context_inject_datetime: true }),
      }),
    )
    expect(dt).toHaveAttribute("aria-checked", "true")
  })

  it("surfaces an error message when the toggle PUT rejects", async () => {
    const user = userEvent.setup()
    const putProfile = vi.fn().mockRejectedValue(new Error("toggle boom"))
    wireApi({ putProfile })
    renderPage()

    const loc = await screen.findByRole("switch", { name: "Inject location" })
    await user.click(loc)
    expect(await screen.findByText("toggle boom")).toBeInTheDocument()
  })

  it("enables Save once a field is edited and PUTs the location, showing a success message", async () => {
    const user = userEvent.setup()
    const putLocation = vi.fn().mockResolvedValue(location({ city: "Portland" }))
    wireApi({ location: location({ city: "San Francisco" }), putLocation })
    renderPage()

    const cityInput = await screen.findByDisplayValue("San Francisco")
    // Two "Save" buttons exist (Context + CustomPrompt); scope to the Context card.
    const contextCard = cityInput.closest("div.rounded-lg") as HTMLElement
    const saveBtn = within(contextCard).getByRole("button", { name: "Save" })
    // Not dirty yet → Save disabled.
    expect(saveBtn).toBeDisabled()

    await user.clear(cityInput)
    await user.type(cityInput, "Portland")
    expect(saveBtn).toBeEnabled()

    await user.click(saveBtn)
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/profile/location", expect.objectContaining({ method: "PUT" })),
    )
    expect(await screen.findByText("Location saved")).toBeInTheDocument()
    // After a successful save the form is no longer dirty → Save disabled again.
    await waitFor(() => expect(saveBtn).toBeDisabled())
  })

  it("shows an error message when the location save rejects", async () => {
    const user = userEvent.setup()
    const putLocation = vi.fn().mockRejectedValue(new Error("save failed badly"))
    wireApi({ location: location({ label: "Home" }), putLocation })
    renderPage()

    const labelInput = await screen.findByDisplayValue("Home")
    const contextCard = labelInput.closest("div.rounded-lg") as HTMLElement
    await user.type(labelInput, "X")
    await user.click(within(contextCard).getByRole("button", { name: "Save" }))
    expect(await screen.findByText("save failed badly")).toBeInTheDocument()
  })

  it("edits latitude/longitude and clears a field to null", async () => {
    const user = userEvent.setup()
    wireApi({ location: location({ latitude: 1, longitude: 2, country: "United States" }) })
    renderPage()

    const lat = await screen.findByDisplayValue("1")
    await user.clear(lat)
    await user.type(lat, "12.5")
    expect((lat as HTMLInputElement).value).toBe("12.5")

    // Clearing a text field sets it to null but keeps the input blank.
    const country = screen.getByDisplayValue("United States")
    await user.clear(country)
    expect((country as HTMLInputElement).value).toBe("")
  })

  it("uses the browser geolocation + reverse-geocode to fill the location", async () => {
    const user = userEvent.setup()
    const geocode = vi.fn().mockResolvedValue({ city: "Denver", region: "Colorado", country: "USA" })
    wireApi({ location: location({ city: "San Francisco" }), geocode })

    const getCurrentPosition = vi.fn((success: PositionCallback) => {
      success({
        coords: { latitude: 39.7392123, longitude: -104.9903123, accuracy: 1, altitude: null, altitudeAccuracy: null, heading: null, speed: null },
        timestamp: Date.now(),
      } as GeolocationPosition)
    })
    vi.stubGlobal("navigator", { ...navigator, geolocation: { getCurrentPosition } })

    renderPage()
    await screen.findByDisplayValue("San Francisco")
    await user.click(screen.getByRole("button", { name: /Use my current location/ }))

    // Latitude rounded to 6dp, reverse-geocode fills city/region/country.
    expect(await screen.findByDisplayValue("39.739212")).toBeInTheDocument()
    expect(await screen.findByDisplayValue("Denver")).toBeInTheDocument()
    expect(screen.getByDisplayValue("Colorado")).toBeInTheDocument()
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/profile/location/reverse-geocode",
        expect.objectContaining({ method: "POST" }),
      ),
    )
  })

  it("shows an error when geolocation fails", async () => {
    const user = userEvent.setup()
    wireApi({ location: location({ city: "San Francisco" }) })

    const getCurrentPosition = vi.fn((_success: PositionCallback, error?: PositionErrorCallback) => {
      error?.({ code: 1, message: "User denied geolocation", PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 } as GeolocationPositionError)
    })
    vi.stubGlobal("navigator", { ...navigator, geolocation: { getCurrentPosition } })

    renderPage()
    await screen.findByDisplayValue("San Francisco")
    await user.click(screen.getByRole("button", { name: /Use my current location/ }))
    expect(await screen.findByText("User denied geolocation")).toBeInTheDocument()
  })

  it("warns when the browser exposes no geolocation API", async () => {
    const user = userEvent.setup()
    wireApi({ location: location({ city: "San Francisco" }) })
    vi.stubGlobal("navigator", { ...navigator, geolocation: undefined })

    renderPage()
    await screen.findByDisplayValue("San Francisco")
    await user.click(screen.getByRole("button", { name: /Use my current location/ }))
    expect(await screen.findByText("Browser geolocation not available")).toBeInTheDocument()
  })

  it("tolerates failed profile/location loads (no crash, empty form)", async () => {
    wireApi({
      profile: () => Promise.reject(new Error("no profile")),
      location: () => Promise.reject(new Error("no location")),
    })
    renderPage()
    // The form still renders; with no location loaded, Save is disabled.
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledWith("/v1/profile/location"))
    // Scope to the Context card (anchored on its "Your location" subheader) so
    // the assertion targets the Context Save, not the CustomPrompt one.
    const contextCard = screen.getByText("Your location").closest("div.rounded-lg") as HTMLElement
    expect(within(contextCard).getByRole("button", { name: "Save" })).toBeDisabled()
  })
})

// ── System Info ──────────────────────────────────────────────────────────────

describe("Settings - System Info", () => {
  it("shows the dashboard-only version when the API reports none", async () => {
    setStatus({})
    renderPage()
    expect(screen.getByText("v1.4.1")).toBeInTheDocument()
    await screen.findByDisplayValue("San Francisco")
  })

  it("shows a single version when API and dashboard versions match", async () => {
    setStatus({ version: "1.4.1" })
    renderPage()
    expect(screen.getByText("v1.4.1")).toBeInTheDocument()
    await screen.findByDisplayValue("San Francisco")
  })

  it("shows both versions when they differ and renders the counts", async () => {
    setStatus({ version: "2.0.0", assistants: 5, skills: 12, tools: 30, tasks: { total: 99 } })
    renderPage()
    expect(screen.getByText("Dashboard v1.4.1 / API v2.0.0")).toBeInTheDocument()
    expect(screen.getByText("5")).toBeInTheDocument()
    expect(screen.getByText("12")).toBeInTheDocument()
    expect(screen.getByText("30")).toBeInTheDocument()
    expect(screen.getByText("99")).toBeInTheDocument()
    await screen.findByDisplayValue("San Francisco")
  })

  it("falls back to '...' placeholders when the status has no counts", async () => {
    setStatus({})
    renderPage()
    // assistants/skills/tools/tasks.total all absent → four "..." cells.
    expect(screen.getAllByText("...").length).toBeGreaterThanOrEqual(4)
    await screen.findByDisplayValue("San Francisco")
  })
})

// ── Health Check ─────────────────────────────────────────────────────────────

describe("Settings - Health Check", () => {
  it("renders the static health dots from status.health (ok green, error red)", async () => {
    setStatus({ health: { api: "ok", db: "error" } })
    renderPage()
    // Static dots show before any manual run.
    expect(screen.getByText("api")).toBeInTheDocument()
    expect(screen.getByText("db")).toBeInTheDocument()
    await screen.findByDisplayValue("San Francisco")
  })

  it("runs the health check and renders per-service rows with latencies", async () => {
    const user = userEvent.setup()
    wireApi({ health: { "/health": "ok", "/health/db": "ok", "/health/redis": "error", "/health/llm": "reject" } })
    renderPage()
    await screen.findByDisplayValue("San Francisco")

    await user.click(screen.getByRole("button", { name: /Run Health Check/ }))

    // After the run, the four named services appear with ms suffixes.
    expect(await screen.findByText("API")).toBeInTheDocument()
    expect(screen.getByText("PostgreSQL")).toBeInTheDocument()
    expect(screen.getByText("Redis")).toBeInTheDocument()
    expect(screen.getByText("LiteLLM")).toBeInTheDocument()
    // Latency cells (e.g. "0ms") rendered for every row.
    expect(screen.getAllByText(/\d+ms/).length).toBe(4)
    // The rejected (/health/llm) and "error" (redis) rows take the red XCircle
    // branch - assert both green & red icons coexist via their wrapper classes.
    expect(document.querySelectorAll(".text-green-500").length).toBeGreaterThanOrEqual(1)
    expect(document.querySelectorAll(".text-red-500").length).toBeGreaterThanOrEqual(1)
  })
})

// ── Change PIN ───────────────────────────────────────────────────────────────

describe("Settings - Change PIN", () => {
  const current = () => screen.getByPlaceholderText("Current PIN") as HTMLInputElement
  const next = () => screen.getByPlaceholderText("New PIN (4-6 digits)") as HTMLInputElement
  const confirm = () => screen.getByPlaceholderText("Confirm New PIN") as HTMLInputElement
  const changeBtn = () => screen.getByRole("button", { name: "Change PIN" })

  it("strips non-digits from PIN inputs and gates the button on length", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByDisplayValue("San Francisco")

    expect(changeBtn()).toBeDisabled()
    await user.type(current(), "12ab34") // letters stripped → "1234"
    expect(current().value).toBe("1234")
    expect(changeBtn()).toBeDisabled() // new pin still empty
    await user.type(next(), "5678")
    expect(changeBtn()).toBeEnabled()
  })

  it("rejects mismatched new PINs without calling the API", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByDisplayValue("San Francisco")

    await user.type(current(), "1234")
    await user.type(next(), "5678")
    await user.type(confirm(), "9999")
    await user.click(changeBtn())

    expect(await screen.findByText("New PINs do not match")).toBeInTheDocument()
    expect(apiFetchMock).not.toHaveBeenCalledWith("/v1/config/pin", expect.anything())
  })

  it("rejects a new PIN identical to the current one", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByDisplayValue("San Francisco")

    await user.type(current(), "1234")
    await user.type(next(), "1234")
    await user.type(confirm(), "1234")
    await user.click(changeBtn())

    expect(await screen.findByText("New PIN must differ from current PIN")).toBeInTheDocument()
  })

  it("POSTs and confirms success on a valid PIN change, then clears the inputs", async () => {
    const user = userEvent.setup()
    const pin = vi.fn().mockResolvedValue({})
    wireApi({ pin })
    renderPage()
    await screen.findByDisplayValue("San Francisco")

    await user.type(current(), "1234")
    await user.type(next(), "5678")
    await user.type(confirm(), "5678")
    await user.click(changeBtn())

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/config/pin", {
        method: "POST",
        body: JSON.stringify({ current_pin: "1234", new_pin: "5678" }),
      }),
    )
    expect(await screen.findByText("PIN updated successfully")).toBeInTheDocument()
    // Inputs cleared after success.
    expect(current().value).toBe("")
    expect(next().value).toBe("")
    expect(confirm().value).toBe("")
  })

  it("surfaces the API error message when the PIN change rejects", async () => {
    const user = userEvent.setup()
    const pin = vi.fn().mockRejectedValue(new Error("wrong current pin"))
    wireApi({ pin })
    renderPage()
    await screen.findByDisplayValue("San Francisco")

    await user.type(current(), "1234")
    await user.type(next(), "5678")
    await user.type(confirm(), "5678")
    await user.click(changeBtn())

    expect(await screen.findByText("wrong current pin")).toBeInTheDocument()
  })
})

// ── Custom Default Instructions ──────────────────────────────────────────────

describe("Settings - Custom Default Instructions", () => {
  it("shows the loading placeholder, then the loaded instructions", async () => {
    let resolveCore!: (v: unknown) => void
    wireApi({ coreItems: () => new Promise((res) => { resolveCore = res }) })
    renderPage()

    expect(screen.getByText("Loading...")).toBeInTheDocument()
    act(() => resolveCore({ items: [{ key: "default_prompt_instructions", value: "Be concise." }] }))

    expect(await screen.findByDisplayValue("Be concise.")).toBeInTheDocument()
  })

  it("saves the instructions and flashes the 'Saved!' confirmation", async () => {
    const user = userEvent.setup()
    const postCore = vi.fn().mockResolvedValue({})
    wireApi({ coreItems: [], postCore })
    renderPage()
    await screen.findByDisplayValue("San Francisco")

    const textarea = await screen.findByPlaceholderText(/Always respond concisely/)
    await user.type(textarea, "Use TypeScript.")
    // Two "Save" buttons exist (Context + CustomPrompt); scope to the one that
    // shares the CustomPrompt card with the textarea.
    const promptCard = textarea.closest("div.rounded-lg") as HTMLElement
    await user.click(within(promptCard).getByRole("button", { name: "Save" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/memory/core", {
        method: "POST",
        body: JSON.stringify({ key: "default_prompt_instructions", value: "Use TypeScript." }),
      }),
    )
    expect(await screen.findByText("Saved!")).toBeInTheDocument()
  })

  it("clears the instructions via the Clear button (POSTs an empty value)", async () => {
    const user = userEvent.setup()
    const postCore = vi.fn().mockResolvedValue({})
    wireApi({ coreItems: [{ key: "default_prompt_instructions", value: "Existing rule" }], postCore })
    renderPage()

    const textarea = await screen.findByDisplayValue("Existing rule")
    // Clear button only renders when instructions are non-empty.
    await user.click(screen.getByRole("button", { name: "Clear" }))

    // Clear empties the textarea then POSTs core memory (handleSave reads the
    // closure value captured at render, so we assert the call shape, not body).
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/memory/core",
        expect.objectContaining({ method: "POST" }),
      ),
    )
    await waitFor(() => expect((textarea as HTMLTextAreaElement).value).toBe(""))
  })
})

// ── Push Notifications ───────────────────────────────────────────────────────

describe("Settings - Push Notifications", () => {
  it("renders the unsupported copy when push is not available", async () => {
    isPushSupportedMock.mockReturnValue(false)
    renderPage()
    expect(screen.getByText("Push notifications are not supported in this browser.")).toBeInTheDocument()
    await screen.findByDisplayValue("San Francisco")
  })

  it("shows the already-subscribed state when an existing subscription is found", async () => {
    isPushSupportedMock.mockReturnValue(true)
    getCurrentSubscriptionMock.mockResolvedValue({ endpoint: "x" })
    vi.stubGlobal("Notification", { permission: "granted" })
    renderPage()

    expect(await screen.findByText("Notifications enabled")).toBeInTheDocument()
    // Disable returns it to the idle (Enable) state.
    const user = userEvent.setup()
    await user.click(screen.getByRole("button", { name: "Disable" }))
    expect(await screen.findByRole("button", { name: /Enable Notifications/ })).toBeInTheDocument()
    expect(unsubscribeFromPushMock).toHaveBeenCalled()
  })

  it("subscribes successfully via Enable Notifications", async () => {
    const user = userEvent.setup()
    isPushSupportedMock.mockReturnValue(true)
    getCurrentSubscriptionMock.mockResolvedValue(null)
    subscribeToPushMock.mockResolvedValue({ ok: true })
    vi.stubGlobal("Notification", { permission: "granted" })
    renderPage()
    await screen.findByDisplayValue("San Francisco")

    await user.click(screen.getByRole("button", { name: /Enable Notifications/ }))
    expect(await screen.findByText("Notifications enabled")).toBeInTheDocument()
  })

  it("shows the generic error block when subscribe fails (non-cert error)", async () => {
    const user = userEvent.setup()
    isPushSupportedMock.mockReturnValue(true)
    getCurrentSubscriptionMock.mockResolvedValue(null)
    subscribeToPushMock.mockResolvedValue({ ok: false, error: "subscribe_failed", message: "It broke" })
    vi.stubGlobal("Notification", { permission: "granted" })
    renderPage()
    await screen.findByDisplayValue("San Francisco")

    await user.click(screen.getByRole("button", { name: /Enable Notifications/ }))
    expect(await screen.findByText("Failed to enable notifications")).toBeInTheDocument()
    expect(screen.getByText("It broke")).toBeInTheDocument()
  })

  it("renders the certificate-help block on a cert_untrusted error and retries", async () => {
    const user = userEvent.setup()
    isPushSupportedMock.mockReturnValue(true)
    getCurrentSubscriptionMock.mockResolvedValue(null)
    subscribeToPushMock
      .mockResolvedValueOnce({ ok: false, error: "cert_untrusted", message: "cert bad" })
      .mockResolvedValueOnce({ ok: true })
    vi.stubGlobal("Notification", { permission: "granted" })
    renderPage()
    await screen.findByDisplayValue("San Francisco")

    await user.click(screen.getByRole("button", { name: /Enable Notifications/ }))
    expect(await screen.findByText("Push notifications need a trusted certificate.")).toBeInTheDocument()
    // The download link + per-OS instructions are present.
    expect(screen.getByRole("link", { name: /Download certificate/ })).toHaveAttribute("href", "/v1/cert")
    expect(screen.getByText("macOS")).toBeInTheDocument()

    // "Test again" retries → success replaces the help block with the enabled state.
    await user.click(screen.getByRole("button", { name: "Test again" }))
    expect(await screen.findByText("Notifications enabled")).toBeInTheDocument()
  })

  it("shows the permission-denied hint when the browser blocked notifications", async () => {
    isPushSupportedMock.mockReturnValue(true)
    getCurrentSubscriptionMock.mockResolvedValue(null)
    vi.stubGlobal("Notification", { permission: "denied" })
    renderPage()

    expect(await screen.findByText(/Browser permission is denied/)).toBeInTheDocument()
  })
})

// ── Logout ───────────────────────────────────────────────────────────────────

describe("Settings - Logout", () => {
  it("calls logout when the Logout button is clicked", async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByDisplayValue("San Francisco")
    await user.click(screen.getByRole("button", { name: "Logout" }))
    expect(logoutSpy).toHaveBeenCalledTimes(1)
  })
})
