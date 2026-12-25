/**
 * Login - PIN-entry route component coverage.
 *
 * Login is a tiny, fully self-contained route: a 4-digit PIN <input> whose
 * onChange strips non-digits and caps at 4 chars, a live "<n>/4 digits"
 * counter, a submit button gated on `pin.length === 4 && !loading`, and a
 * submit handler that calls `useAuth().login(pin)` then `navigate("/")`,
 * surfacing thrown errors and toggling a "Logging in..." loading label.
 *
 * I/O / collaborator seams we mock:
 *   - `../../lib/auth` useAuth → a vi.fn() `login` we resolve / reject / hang
 *     to drive the success, error, and in-flight branches without the real
 *     AuthProvider's apiFetch/localStorage tree.
 *   - react-router-dom useNavigate → a partial mock so the real <MemoryRouter>
 *     still works while we assert navigate("/") on the success path.
 *
 * Branch surface covered:
 *   - Static chrome: brand, prompt, placeholder, initial 0/4 counter, disabled
 *     button with the "Login" label.
 *   - onChange sanitiser: digit typing updates pin + counter; non-digit chars
 *     are dropped; input is capped at 4 digits even when more are typed.
 *   - Submit gating: button stays disabled below 4 digits, enables at exactly 4.
 *   - Success path: login(pin) called with the typed PIN, then navigate("/"),
 *     no error shown, button returns to "Login".
 *   - Error path (Error instance): the thrown message is rendered, navigate is
 *     NOT called, and loading resets.
 *   - Error path (non-Error throw): falls back to the "Login failed" copy.
 *   - In-flight: while login() is pending the button shows "Logging in..." and
 *     is disabled, then settles.
 *   - preventDefault: form submit does not navigate the jsdom document.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention; the page imports `../lib/auth`, so from
 * src/pages/__tests__/ it resolves as `../../lib/auth`.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"
import type { ReactNode } from "react"

// ── Collaborator seams ───────────────────────────────────────────────────────

// useAuth's only consumer-visible surface for Login is `login`; stub the whole
// module so we never drag in the real AuthProvider / apiFetch / localStorage.
const loginMock = vi.fn<(pin: string) => Promise<void>>()
vi.mock("../../lib/auth", () => ({
  useAuth: () => ({
    isAuthenticated: false,
    isLoading: false,
    login: loginMock,
    logout: vi.fn(),
  }),
}))

// Partial-mock react-router-dom: keep the real MemoryRouter et al, but swap
// useNavigate for a spy so we can assert the post-login redirect.
const navigateMock = vi.fn()
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>()
  return { ...actual, useNavigate: () => navigateMock }
})

import Login from "../Login"

const login = loginMock as unknown as Mock

// ── Harness ──────────────────────────────────────────────────────────────────

function renderPage() {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MemoryRouter initialEntries={["/login"]}>{children}</MemoryRouter>
  )
  return render(<Login />, { wrapper })
}

const pinInput = () => screen.getByPlaceholderText("4-digit PIN") as HTMLInputElement
const submitButton = () => screen.getByRole("button", { name: /Login|Logging in/ })

beforeEach(() => {
  loginMock.mockReset()
  navigateMock.mockReset()
})

afterEach(() => {
  vi.clearAllMocks()
})

// ── Static chrome ─────────────────────────────────────────────────────────────

describe("Login - static chrome", () => {
  it("renders the brand, prompt, PIN field, zero counter, and disabled Login button", () => {
    renderPage()

    expect(screen.getByRole("heading", { name: /SandCastles/ })).toBeInTheDocument()
    expect(screen.getByText("Enter your PIN to continue")).toBeInTheDocument()

    const input = pinInput()
    expect(input).toBeInTheDocument()
    expect(input).toHaveAttribute("type", "password")
    expect(input).toHaveAttribute("maxLength", "4")
    expect(input.value).toBe("")

    expect(screen.getByText("0/4 digits")).toBeInTheDocument()

    const btn = submitButton()
    expect(btn).toHaveTextContent("Login")
    expect(btn).toBeDisabled()
  })

  it("shows no error message on first render", () => {
    renderPage()
    expect(screen.queryByText("Login failed")).not.toBeInTheDocument()
  })
})

// ── onChange sanitiser + counter ──────────────────────────────────────────────

describe("Login - PIN input sanitiser", () => {
  it("accepts digits and advances the digit counter as they are typed", async () => {
    const user = userEvent.setup()
    renderPage()
    const input = pinInput()

    await user.type(input, "12")
    expect(input.value).toBe("12")
    expect(screen.getByText("2/4 digits")).toBeInTheDocument()

    await user.type(input, "34")
    expect(input.value).toBe("1234")
    expect(screen.getByText("4/4 digits")).toBeInTheDocument()
  })

  it("strips non-digit characters from typed input", async () => {
    const user = userEvent.setup()
    renderPage()
    const input = pinInput()

    await user.type(input, "1a2b")
    // letters dropped by the \D replace → only the two digits survive.
    expect(input.value).toBe("12")
    expect(screen.getByText("2/4 digits")).toBeInTheDocument()
  })

  it("caps the PIN at four digits even when more are typed", async () => {
    const user = userEvent.setup()
    renderPage()
    const input = pinInput()

    await user.type(input, "123456789")
    expect(input.value).toBe("1234")
    expect(screen.getByText("4/4 digits")).toBeInTheDocument()
  })
})

// ── Submit gating ─────────────────────────────────────────────────────────────

describe("Login - submit button gating", () => {
  it("keeps the button disabled below four digits and enables it at exactly four", async () => {
    const user = userEvent.setup()
    renderPage()
    const input = pinInput()

    await user.type(input, "123")
    expect(submitButton()).toBeDisabled()

    await user.type(input, "4")
    expect(submitButton()).toBeEnabled()
  })
})

// ── Success path ──────────────────────────────────────────────────────────────

describe("Login - successful login", () => {
  it("calls login with the entered PIN then navigates home, leaving no error", async () => {
    const user = userEvent.setup()
    login.mockResolvedValue(undefined)
    renderPage()

    await user.type(pinInput(), "4321")
    await user.click(submitButton())

    await waitFor(() => expect(login).toHaveBeenCalledWith("4321"))
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/"))

    expect(screen.queryByText("Login failed")).not.toBeInTheDocument()
    // Button settles back to the idle label.
    await waitFor(() => expect(submitButton()).toHaveTextContent("Login"))
  })
})

// ── Error paths ───────────────────────────────────────────────────────────────

describe("Login - failed login", () => {
  it("renders the thrown Error message and does not navigate", async () => {
    const user = userEvent.setup()
    login.mockRejectedValue(new Error("Invalid PIN"))
    renderPage()

    await user.type(pinInput(), "0000")
    await user.click(submitButton())

    await waitFor(() => expect(screen.getByText("Invalid PIN")).toBeInTheDocument())
    expect(navigateMock).not.toHaveBeenCalled()
    // Loading resets → the button is interactive again with the idle label.
    await waitFor(() => expect(submitButton()).toHaveTextContent("Login"))
    expect(submitButton()).toBeEnabled()
  })

  it("falls back to the generic 'Login failed' copy when a non-Error is thrown", async () => {
    const user = userEvent.setup()
    login.mockRejectedValue("boom")
    renderPage()

    await user.type(pinInput(), "1111")
    await user.click(submitButton())

    await waitFor(() => expect(screen.getByText("Login failed")).toBeInTheDocument())
    expect(navigateMock).not.toHaveBeenCalled()
  })

  it("clears a prior error when a fresh submit succeeds", async () => {
    const user = userEvent.setup()
    login.mockRejectedValueOnce(new Error("Invalid PIN")).mockResolvedValueOnce(undefined)
    renderPage()

    await user.type(pinInput(), "2222")
    await user.click(submitButton())
    await waitFor(() => expect(screen.getByText("Invalid PIN")).toBeInTheDocument())

    // Re-submit (PIN still 4 digits) → setError("") clears it, then navigates.
    await user.click(submitButton())
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/"))
    expect(screen.queryByText("Invalid PIN")).not.toBeInTheDocument()
  })
})

// ── In-flight loading state ────────────────────────────────────────────────────

describe("Login - in-flight state", () => {
  it("shows the 'Logging in...' label and disables the button while login is pending", async () => {
    const user = userEvent.setup()
    let resolveLogin: () => void = () => {}
    login.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveLogin = resolve
        }),
    )
    renderPage()

    await user.type(pinInput(), "4321")
    await user.click(submitButton())

    // While the login promise hangs, the loading branch renders.
    await waitFor(() => expect(submitButton()).toHaveTextContent("Logging in..."))
    expect(submitButton()).toBeDisabled()
    expect(navigateMock).not.toHaveBeenCalled()

    // Resolve → finally{} clears loading, success branch navigates.
    resolveLogin()
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith("/"))
    await waitFor(() => expect(submitButton()).toHaveTextContent("Login"))
  })
})

// ── preventDefault wiring ──────────────────────────────────────────────────────

describe("Login - form submission", () => {
  it("prevents the native form navigation (jsdom location stays put)", async () => {
    const user = userEvent.setup()
    login.mockResolvedValue(undefined)
    const before = window.location.href
    renderPage()

    await user.type(pinInput(), "5555")
    await user.click(submitButton())

    await waitFor(() => expect(login).toHaveBeenCalled())
    // preventDefault() means the browser never performed a GET on the form.
    expect(window.location.href).toBe(before)
  })
})
