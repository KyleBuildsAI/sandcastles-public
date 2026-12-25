import { createContext, useContext, useState, useEffect, type ReactNode } from "react"
import { apiFetch } from "./api"

interface AuthContextType {
  isAuthenticated: boolean
  isLoading: boolean
  // Returns { totpRequired: true } when the credential was accepted but a
  // second factor is still needed; the caller then re-submits with the code.
  // `secret` is the admin password (or the legacy PIN while no password is set).
  login: (secret: string, code?: string) => Promise<{ totpRequired?: boolean }>
  logout: () => void
}

const AuthContext = createContext<AuthContextType>({
  isAuthenticated: false,
  isLoading: true,
  login: async () => ({}),
  logout: () => {},
})

export function useAuth() {
  return useContext(AuthContext)
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [isAuthenticated, setIsAuthenticated] = useState(false)
  const [isLoading, setIsLoading] = useState(true)

  useEffect(() => {
    // Auth is ALWAYS required now (the server-side auth-off toggle is
    // retired), so the only question is whether this browser has a session.
    const token = localStorage.getItem("sandcastles_token")
    if (token) {
      apiFetch("/v1/auth/verify", { method: "POST" })
        .then(() => setIsAuthenticated(true))
        .catch(() => {
          localStorage.removeItem("sandcastles_token")
          setIsAuthenticated(false)
        })
        .finally(() => setIsLoading(false))
    } else {
      setIsLoading(false)
    }
  }, [])

  // Raw fetch (not apiFetch) so a wrong credential/2FA code returns its 401
  // here instead of triggering apiFetch's session-expired redirect. The
  // server treats `password` as the admin password when one is configured,
  // and falls back to legacy PIN semantics otherwise.
  const login = async (secret: string, code?: string): Promise<{ totpRequired?: boolean }> => {
    const res = await fetch("/v1/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(code ? { password: secret, code } : { password: secret }),
    })
    const data = (await res.json().catch(() => ({}))) as { token?: string; totp_required?: boolean; error?: string }
    if (!res.ok) throw new Error(data.error || `Login failed (${res.status})`)
    if (data.totp_required && !data.token) return { totpRequired: true }
    if (data.token) {
      localStorage.setItem("sandcastles_token", data.token)
      setIsAuthenticated(true)
    }
    return {}
  }

  const logout = () => {
    localStorage.removeItem("sandcastles_token")
    setIsAuthenticated(false)
    window.location.href = "/login"
  }

  return (
    <AuthContext.Provider value={{ isAuthenticated, isLoading, login, logout }}>
      {children}
    </AuthContext.Provider>
  )
}
