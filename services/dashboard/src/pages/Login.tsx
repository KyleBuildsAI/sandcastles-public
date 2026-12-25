import { useState, useEffect } from "react"
import { useAuth } from "../lib/auth"

export default function Login() {
  const { login } = useAuth()
  const [secret, setSecret] = useState("")
  const [code, setCode] = useState("")
  const [step, setStep] = useState<"credential" | "2fa">("credential")
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)
  const [googleEnabled, setGoogleEnabled] = useState(false)
  const [passwordMode, setPasswordMode] = useState(true)
  const [ssoError, setSsoError] = useState<string | null>(null)

  useEffect(() => {
    // Show the Google button only when SSO is configured + enabled.
    fetch("/v1/auth/sso-status")
      .then((r) => r.json())
      .then((d) => setGoogleEnabled(!!d.google_enabled))
      .catch(() => setGoogleEnabled(false))
    // Password vs legacy-PIN login field (server decides which it accepts).
    fetch("/v1/auth/status")
      .then((r) => r.json())
      .then((d) => setPasswordMode(d.password_configured !== false))
      .catch(() => setPasswordMode(true))
    // Surface an SSO callback error redirected back as ?sso_error=...
    const err = new URLSearchParams(window.location.search).get("sso_error")
    if (err) setSsoError(err)
  }, [])

  const submitCredential = async (e: React.FormEvent) => {
    e.preventDefault()
    setError("")
    setLoading(true)
    try {
      const r = await login(secret)
      if (r.totpRequired) {
        setStep("2fa")
      } else {
        window.location.assign("/")
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed")
    } finally {
      setLoading(false)
    }
  }

  const submitCode = async (e: React.FormEvent) => {
    e.preventDefault()
    setError("")
    setLoading(true)
    try {
      await login(secret, code.trim())
      window.location.assign("/")
    } catch (err) {
      setError(err instanceof Error ? err.message : "Verification failed")
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-[#0a0a0a]">
      <div className="w-full max-w-sm p-8 rounded-xl border border-[#27272a] bg-[#111111]">
        <h1 className="text-2xl font-bold text-center mb-2 text-white">🏰 SandCastles</h1>

        {step === "credential" ? (
          <>
            <p className="text-sm text-center mb-6 text-[#a1a1aa]">
              {passwordMode ? "Enter your password to continue" : "Enter your PIN to continue"}
            </p>
            <form onSubmit={submitCredential}>
              <input
                type="password"
                inputMode={passwordMode ? "text" : "numeric"}
                autoComplete="current-password"
                placeholder={passwordMode ? "Password" : "PIN"}
                value={secret}
                onChange={(e) => setSecret(passwordMode ? e.target.value : e.target.value.replace(/\D/g, "").slice(0, 6))}
                className={`w-full px-4 py-3 rounded-lg bg-[#0a0a0a] border border-[#27272a] text-white focus:outline-none focus:ring-2 focus:ring-sc-accent mb-4 ${passwordMode ? "text-base" : "text-center text-2xl tracking-[0.5em] placeholder:tracking-normal placeholder:text-sm"}`}
                autoFocus
              />
              {error && <p className="text-red-400 text-sm text-center mb-4">{error}</p>}
              {ssoError && <p className="text-amber-400 text-sm text-center mb-4">Google sign-in: {ssoError}</p>}
              <button
                type="submit"
                disabled={(passwordMode ? secret.length < 1 : secret.length < 4) || loading}
                className="w-full py-3 rounded-lg bg-sc-accent hover:bg-sc-accent-strong disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium transition-colors"
              >
                {loading ? "Logging in..." : "Login"}
              </button>
            </form>

            {googleEnabled && (
              <>
                <div className="flex items-center gap-3 my-5">
                  <div className="h-px flex-1 bg-[#27272a]" />
                  <span className="text-xs text-[#71717a]">or</span>
                  <div className="h-px flex-1 bg-[#27272a]" />
                </div>
                <a
                  href="/v1/auth/google/start"
                  className="w-full flex items-center justify-center gap-2 py-3 rounded-lg border border-[#27272a] bg-white text-[#1f1f23] font-medium hover:bg-sc-text-strong transition-colors"
                >
                  <GoogleGlyph />
                  Sign in with Google
                </a>
              </>
            )}
          </>
        ) : (
          <>
            <p className="text-sm text-center mb-6 text-[#a1a1aa]">
              Enter the 6-digit code from your authenticator app (or a recovery code).
            </p>
            <form onSubmit={submitCode}>
              <input
                type="text"
                inputMode="text"
                autoComplete="one-time-code"
                maxLength={11}
                placeholder="123456"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/[^0-9a-fA-F-]/g, "").slice(0, 11))}
                className="w-full px-4 py-3 rounded-lg bg-[#0a0a0a] border border-[#27272a] text-white text-center text-2xl tracking-[0.3em] placeholder:tracking-normal placeholder:text-sm focus:outline-none focus:ring-2 focus:ring-sc-accent mb-4"
                autoFocus
              />
              {error && <p className="text-red-400 text-sm text-center mb-4">{error}</p>}
              <button
                type="submit"
                disabled={code.trim().length < 6 || loading}
                className="w-full py-3 rounded-lg bg-sc-accent hover:bg-sc-accent-strong disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium transition-colors"
              >
                {loading ? "Verifying..." : "Verify"}
              </button>
            </form>
            <button
              onClick={() => { setStep("credential"); setCode(""); setError("") }}
              className="w-full mt-3 text-xs text-[#71717a] hover:text-[#a1a1aa]"
            >
              Back
            </button>
          </>
        )}
      </div>
    </div>
  )
}

function GoogleGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  )
}
