/**
 * Auth context - AuthProvider + useAuth coverage.
 *
 * Vitest, jsdom environment. We mock the `./api` module so `apiFetch` is a
 * controllable spy (the only I/O seam auth.tsx touches besides localStorage and
 * window.location). Every exported symbol and branch is exercised:
 *   - useAuth() default value (outside a provider) and provided value.
 *   - AuthProvider mount effect: token-present + verify-ok, token-present +
 *     verify-rejects, and token-absent.
 *   - login(): stores the returned token and flips isAuthenticated.
 *   - logout(): clears the token, resets auth, and navigates to /login.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import type { ReactNode } from "react"
import { render, renderHook, screen, act, waitFor } from "@testing-library/react"
import { AuthProvider, useAuth } from "../auth"

// Mock the api client: auth.tsx imports { apiFetch } from "./api".
vi.mock("../api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../api"
const apiFetchMock = apiFetch as unknown as Mock

const TOKEN_KEY = "sandcastles_token"

// A replaceable window.location whose href setter is just a recorded property
// (jsdom would otherwise attempt a real navigation on assignment).
let hrefValue = ""
const originalLocation = window.location

function installLocationStub() {
  hrefValue = "/dashboard"
  Object.defineProperty(window, "location", {
    configurable: true,
    value: {
      get href() {
        return hrefValue
      },
      set href(next: string) {
        hrefValue = next
      },
    } as unknown as Location,
  })
}

const wrapper = ({ children }: { children: ReactNode }) => (
  <AuthProvider>{children}</AuthProvider>
)

beforeEach(() => {
  localStorage.clear()
  installLocationStub()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  Object.defineProperty(window, "location", {
    configurable: true,
    value: originalLocation,
  })
})

describe("useAuth (default context, no provider)", () => {
  it("returns the default unauthenticated context shape", () => {
    const { result } = renderHook(() => useAuth())
    expect(result.current.isAuthenticated).toBe(false)
    expect(result.current.isLoading).toBe(true)
    expect(typeof result.current.login).toBe("function")
    expect(typeof result.current.logout).toBe("function")
  })

  it("default login/logout are inert no-ops that do not throw", async () => {
    const { result } = renderHook(() => useAuth())
    await expect(result.current.login("0000")).resolves.toBeUndefined()
    expect(() => result.current.logout()).not.toThrow()
    // No api/localStorage side effects from the default context implementation.
    expect(apiFetchMock).not.toHaveBeenCalled()
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull()
  })
})

describe("AuthProvider mount effect", () => {
  it("with no token: skips verify and finishes loading unauthenticated", async () => {
    const { result } = renderHook(() => useAuth(), { wrapper })

    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.isAuthenticated).toBe(false)
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it("with a token + verify success: authenticates and stops loading", async () => {
    localStorage.setItem(TOKEN_KEY, "stored-token")
    apiFetchMock.mockResolvedValueOnce({})

    const { result } = renderHook(() => useAuth(), { wrapper })

    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.isAuthenticated).toBe(true)
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/auth/verify", { method: "POST" })
    // A valid token is left in place.
    expect(localStorage.getItem(TOKEN_KEY)).toBe("stored-token")
  })

  it("with a token + verify failure: clears the token and stays unauthenticated", async () => {
    localStorage.setItem(TOKEN_KEY, "stale-token")
    apiFetchMock.mockRejectedValueOnce(new Error("Session expired"))

    const { result } = renderHook(() => useAuth(), { wrapper })

    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.isAuthenticated).toBe(false)
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull()
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/auth/verify", { method: "POST" })
  })
})

describe("AuthProvider.login", () => {
  it("posts the pin, stores the returned token, and authenticates", async () => {
    // No stored token at mount → effect short-circuits, loading resolves.
    apiFetchMock.mockResolvedValueOnce({ token: "fresh-token" })

    const { result } = renderHook(() => useAuth(), { wrapper })
    await waitFor(() => expect(result.current.isLoading).toBe(false))
    expect(result.current.isAuthenticated).toBe(false)

    await act(async () => {
      await result.current.login("1234")
    })

    expect(apiFetchMock).toHaveBeenCalledWith("/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ pin: "1234" }),
    })
    expect(localStorage.getItem(TOKEN_KEY)).toBe("fresh-token")
    expect(result.current.isAuthenticated).toBe(true)
  })

  it("propagates a rejected login and leaves state unauthenticated", async () => {
    const { result } = renderHook(() => useAuth(), { wrapper })
    await waitFor(() => expect(result.current.isLoading).toBe(false))

    apiFetchMock.mockRejectedValueOnce(new Error("Invalid PIN"))

    await act(async () => {
      await expect(result.current.login("4321")).rejects.toThrow("Invalid PIN")
    })

    expect(localStorage.getItem(TOKEN_KEY)).toBeNull()
    expect(result.current.isAuthenticated).toBe(false)
  })
})

describe("AuthProvider.logout", () => {
  it("clears the token, de-authenticates, and navigates to /login", async () => {
    // Arrive authenticated (token present + verify ok) so logout has work to do.
    localStorage.setItem(TOKEN_KEY, "live-token")
    apiFetchMock.mockResolvedValueOnce({})

    const { result } = renderHook(() => useAuth(), { wrapper })
    await waitFor(() => expect(result.current.isAuthenticated).toBe(true))

    act(() => {
      result.current.logout()
    })

    expect(localStorage.getItem(TOKEN_KEY)).toBeNull()
    expect(result.current.isAuthenticated).toBe(false)
    expect(window.location.href).toBe("/login")
  })
})

describe("AuthProvider rendering", () => {
  it("renders its children", () => {
    render(
      <AuthProvider>
        <div data-testid="child">authenticated area</div>
      </AuthProvider>,
    )
    expect(screen.getByTestId("child")).toHaveTextContent("authenticated area")
  })
})
