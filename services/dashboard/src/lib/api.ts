const API_BASE = ""

export async function apiFetch<T>(path: string, options?: RequestInit, opts?: { noAuthRedirect?: boolean }): Promise<T> {
  // C5: Include credentials so the httpOnly cookie is sent with every request.
  // Also keep the Bearer header path for backward compat (WS auth still needs it).
  const token = localStorage.getItem("sandcastles_token")
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...((options?.headers as Record<string, string>) || {}),
  }
  if (token) headers["Authorization"] = `Bearer ${token}`

  const res = await fetch(`${API_BASE}${path}`, { ...options, headers, credentials: "include" })

  if (res.status === 401) {
    // noAuthRedirect: for "is there a session?" checks (e.g. /v1/auth/verify),
    // a 401 is a valid "no session" answer, not an expiry. The caller handles it
    // so pages like Settings don't get bounced when auth is optional.
    if (opts?.noAuthRedirect) throw new Error("Unauthorized")
    localStorage.removeItem("sandcastles_token")
    window.location.href = "/login"
    throw new Error("Session expired")
  }

  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }))
    throw new Error(body.error || `HTTP ${res.status}`)
  }

  return res.json()
}
