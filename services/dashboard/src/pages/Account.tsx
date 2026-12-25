import { useState, useEffect, useCallback, type ReactNode } from "react"
import { apiFetch } from "../lib/api"
import Switch from "../components/ui/Switch"
import {
  User, Mail, KeyRound, Smartphone, Globe, Copy, Check,
  Loader2, AlertTriangle, Download, Trash2, RefreshCw, Upload, LogOut,
} from "../components/lucide"

// ─── Shared types ────────────────────────────────────────────────────────────

interface Profile { username: string; email: string | null; avatar_url: string | null }

interface SecurityState {
  totp_enabled: boolean
  totp_pending: boolean
  recovery_codes_remaining: number
  google_oauth_enabled: boolean
  google_oauth_configured: boolean
  google_client_id: string | null
  google_allowed_emails: string[]
}

interface SsoConfig extends SecurityState { redirect_uri: string }

// ─── Shared UI ───────────────────────────────────────────────────────────────

function Card({ icon, title, desc, children }: { icon: ReactNode; title: string; desc?: string; children: ReactNode }) {
  return (
    <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
      <h2 className="text-sm font-medium text-sc-text-secondary mb-1 flex items-center gap-1.5">{icon} {title}</h2>
      {desc && <p className="text-xs text-sc-dim mb-3 leading-relaxed">{desc}</p>}
      <div className={desc ? "" : "mt-3"}>{children}</div>
    </div>
  )
}

const inputCls = "w-full bg-sc-bg border border-sc-border rounded px-2.5 py-1.5 text-sm text-sc-text-bright focus:outline-none focus:border-sc-border-strong"
const btnPrimary = "px-3 py-1.5 rounded bg-sc-accent hover:bg-sc-accent-hover disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-medium inline-flex items-center gap-1.5"
const btnGhost = "px-3 py-1.5 rounded bg-sc-elevated hover:bg-sc-border-strong disabled:opacity-50 text-sc-text-bright text-sm inline-flex items-center gap-1.5"

function Msg({ msg }: { msg: { type: "ok" | "err"; text: string } | null }) {
  if (!msg) return null
  return <p className={`text-sm mt-2 ${msg.type === "ok" ? "text-emerald-400" : "text-red-400"}`}>{msg.text}</p>
}

function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      onClick={async () => { try { await navigator.clipboard.writeText(value); setDone(true); setTimeout(() => setDone(false), 1500) } catch { /* ignore */ } }}
      className={btnGhost}
    >
      {done ? <Check size={13} /> : <Copy size={13} />}{done ? "Copied" : label}
    </button>
  )
}

// ─── Profile ─────────────────────────────────────────────────────────────────

function ProfileCard() {
  const [p, setP] = useState<Profile | null>(null)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null)

  useEffect(() => { apiFetch<Profile>("/v1/profile").then(setP).catch(() => {}) }, [])

  const save = async () => {
    if (!p) return
    setSaving(true); setMsg(null)
    try {
      const updated = await apiFetch<Profile>("/v1/profile", { method: "PUT", body: JSON.stringify({ username: p.username, email: p.email }) })
      setP((prev) => prev ? { ...prev, ...updated } : updated); setDirty(false)
      setMsg({ type: "ok", text: "Profile saved" })
    } catch (err) { setMsg({ type: "err", text: err instanceof Error ? err.message : "Failed to save" }) }
    finally { setSaving(false) }
  }

  const onAvatar = async (file: File) => {
    const reader = new FileReader()
    reader.onload = async () => {
      try {
        const base64 = String(reader.result)
        const r = await apiFetch<{ avatar_url: string }>("/v1/profile/avatar/upload", { method: "POST", body: JSON.stringify({ image_base64: base64, mime_type: file.type }) })
        setP((prev) => prev ? { ...prev, avatar_url: r.avatar_url } : prev)
        setMsg({ type: "ok", text: "Avatar updated" })
      } catch (err) { setMsg({ type: "err", text: err instanceof Error ? err.message : "Upload failed" }) }
    }
    reader.readAsDataURL(file)
  }

  const clearAvatar = async () => {
    try { await apiFetch("/v1/profile/avatar", { method: "DELETE" }); setP((prev) => prev ? { ...prev, avatar_url: null } : prev) }
    catch { /* ignore */ }
  }

  const initials = (p?.username || "U").trim().slice(0, 2).toUpperCase()

  return (
    <Card icon={<User size={14} />} title="Profile" desc="Your display name, email, and avatar.">
      <div className="flex items-start gap-4">
        <div className="shrink-0">
          {p?.avatar_url
            ? <img src={p.avatar_url} alt="avatar" className="w-16 h-16 rounded-full object-cover border border-sc-border-strong" />
            : <div className="w-16 h-16 rounded-full bg-sc-elevated border border-sc-border-strong flex items-center justify-center text-lg font-semibold text-sc-text-secondary">{initials}</div>}
          <div className="flex flex-col gap-1 mt-2">
            <label className="text-[11px] text-sc-muted hover:text-sc-text-bright cursor-pointer inline-flex items-center gap-1">
              <Upload size={11} /> Upload
              <input type="file" accept="image/*" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) onAvatar(f) }} />
            </label>
            {p?.avatar_url && <button onClick={clearAvatar} className="text-[11px] text-sc-dim hover:text-red-400 inline-flex items-center gap-1"><Trash2 size={11} /> Remove</button>}
          </div>
        </div>
        <div className="flex-1 min-w-0 space-y-3">
          <label className="block">
            <span className="block text-[11px] text-sc-dim mb-1">Display name</span>
            <input className={inputCls} value={p?.username ?? ""} onChange={(e) => { setP((prev) => prev ? { ...prev, username: e.target.value } : prev); setDirty(true) }} maxLength={64} />
          </label>
          <label className="block">
            <span className="block text-[11px] text-sc-dim mb-1 inline-flex items-center gap-1"><Mail size={11} /> Email</span>
            <input className={inputCls} type="email" value={p?.email ?? ""} onChange={(e) => { setP((prev) => prev ? { ...prev, email: e.target.value || null } : prev); setDirty(true) }} placeholder="you@example.com" />
          </label>
          <div className="flex items-center gap-2">
            <button onClick={save} disabled={!dirty || saving} className={btnPrimary}>{saving && <Loader2 size={14} className="animate-spin" />} Save</button>
            <Msg msg={msg} />
          </div>
        </div>
      </div>
    </Card>
  )
}

// ─── Security Credentials (PIN) ──────────────────────────────────────────────

function CredentialsCard() {
  const [cur, setCur] = useState(""); const [next, setNext] = useState(""); const [confirm, setConfirm] = useState("")
  const [msg, setMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [expires, setExpires] = useState<string | null>(null)

  useEffect(() => {
    apiFetch<{ valid: boolean; expires_at: string }>("/v1/auth/verify", { method: "POST" }, { noAuthRedirect: true })
      .then((d) => setExpires(d.expires_at)).catch(() => {})
  }, [])

  const change = async () => {
    if (!/^\d{4,6}$/.test(cur)) { setMsg({ type: "err", text: "Current PIN must be 4-6 digits" }); return }
    if (!/^\d{4,6}$/.test(next)) { setMsg({ type: "err", text: "New PIN must be 4-6 digits" }); return }
    if (next !== confirm) { setMsg({ type: "err", text: "New PINs do not match" }); return }
    if (next === cur) { setMsg({ type: "err", text: "New PIN must differ from current" }); return }
    setBusy(true); setMsg(null)
    try {
      await apiFetch("/v1/auth/rotate-pin", { method: "POST", body: JSON.stringify({ current_pin: cur, new_pin: next }) })
      setMsg({ type: "ok", text: "PIN updated" }); setCur(""); setNext(""); setConfirm("")
    } catch (err) { setMsg({ type: "err", text: err instanceof Error ? err.message : "Failed" }) }
    finally { setBusy(false) }
  }

  const logoutAll = async () => {
    try { await apiFetch("/v1/account/logout-all", { method: "POST" }) } catch { /* revoked anyway */ }
    localStorage.removeItem("sandcastles_token")
    window.location.href = "/login"
  }

  return (
    <Card icon={<KeyRound size={14} />} title="Security credentials" desc="Your login PIN and current session.">
      {expires && <p className="text-xs text-sc-dim mb-3">This session expires <span className="text-sc-text-secondary">{new Date(expires).toLocaleString()}</span>.</p>}
      <div className="space-y-2 max-w-xs">
        <input type="password" inputMode="numeric" placeholder="Current PIN" value={cur} onChange={(e) => setCur(e.target.value.replace(/\D/g, "").slice(0, 6))} className={inputCls} autoComplete="current-password" />
        <input type="password" inputMode="numeric" placeholder="New PIN (4-6 digits)" value={next} onChange={(e) => setNext(e.target.value.replace(/\D/g, "").slice(0, 6))} className={inputCls} autoComplete="new-password" />
        <input type="password" inputMode="numeric" placeholder="Confirm new PIN" value={confirm} onChange={(e) => setConfirm(e.target.value.replace(/\D/g, "").slice(0, 6))} className={inputCls} autoComplete="new-password" />
        <button onClick={change} disabled={busy || cur.length < 4 || next.length < 4} className={btnPrimary}>{busy && <Loader2 size={14} className="animate-spin" />} Change PIN</button>
        <Msg msg={msg} />
      </div>
      <div className="mt-4 pt-3 border-t border-sc-border">
        <p className="text-xs text-sc-dim mb-2">Lost a device? Sign out everywhere. Every active session, including this one, is revoked and must sign in again.</p>
        <button onClick={logoutAll} className="px-3 py-1.5 rounded bg-red-600/20 hover:bg-red-600/30 text-red-400 text-sm border border-red-600/30 inline-flex items-center gap-1.5">
          <LogOut size={13} /> Log out all devices
        </button>
      </div>
    </Card>
  )
}

// ─── Two-Factor Authentication ───────────────────────────────────────────────

function TwoFactorCard({ state, refresh }: { state: SecurityState | null; refresh: () => void }) {
  const [mode, setMode] = useState<"idle" | "verify" | "recovery">("idle")
  const [setupData, setSetupData] = useState<{ secret: string; otpauth_uri: string } | null>(null)
  const [code, setCode] = useState("")
  const [pin, setPin] = useState("")
  const [recovery, setRecovery] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null)

  const beginSetup = async () => {
    setBusy(true); setMsg(null)
    try { const d = await apiFetch<{ secret: string; otpauth_uri: string }>("/v1/account/2fa/setup", { method: "POST" }); setSetupData(d); setMode("verify") }
    catch (err) { setMsg({ type: "err", text: err instanceof Error ? err.message : "Failed" }) }
    finally { setBusy(false) }
  }

  const enable = async () => {
    setBusy(true); setMsg(null)
    try {
      const d = await apiFetch<{ enabled: boolean; recovery_codes: string[] }>("/v1/account/2fa/enable", { method: "POST", body: JSON.stringify({ code: code.trim() }) })
      setRecovery(d.recovery_codes); setMode("recovery"); setCode(""); refresh()
    } catch (err) { setMsg({ type: "err", text: err instanceof Error ? err.message : "Invalid code" }) }
    finally { setBusy(false) }
  }

  const disable = async () => {
    setBusy(true); setMsg(null)
    try { await apiFetch("/v1/account/2fa/disable", { method: "POST", body: JSON.stringify({ pin }) }); setPin(""); setMode("idle"); refresh(); setMsg({ type: "ok", text: "2FA disabled" }) }
    catch (err) { setMsg({ type: "err", text: err instanceof Error ? err.message : "Failed" }) }
    finally { setBusy(false) }
  }

  const regen = async () => {
    setBusy(true); setMsg(null)
    try { const d = await apiFetch<{ recovery_codes: string[] }>("/v1/account/2fa/recovery-codes", { method: "POST", body: JSON.stringify({ pin }) }); setRecovery(d.recovery_codes); setMode("recovery"); setPin(""); refresh() }
    catch (err) { setMsg({ type: "err", text: err instanceof Error ? err.message : "Failed" }) }
    finally { setBusy(false) }
  }

  const enabled = !!state?.totp_enabled

  return (
    <Card
      icon={<Smartphone size={14} />}
      title="Two-factor authentication"
      desc="Require a time-based code from an authenticator app at login, in addition to your PIN."
    >
      <div className="mb-3">
        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${enabled ? "bg-emerald-500/15 text-emerald-400" : "bg-sc-border-strong/40 text-sc-muted"}`}>
          {enabled ? "Enabled" : "Disabled"}
        </span>
        {enabled && <span className="text-xs text-sc-dim ml-2">{state?.recovery_codes_remaining ?? 0} recovery codes remaining</span>}
      </div>

      {mode === "recovery" && recovery.length > 0 && (
        <div className="mb-3 p-3 rounded-lg border border-amber-500/30 bg-amber-500/10">
          <div className="flex items-center gap-1.5 text-amber-400 text-sm font-medium mb-2"><AlertTriangle size={14} /> Save your recovery codes</div>
          <p className="text-xs text-amber-300/80 mb-2">Each code works once if you lose your authenticator. They will not be shown again.</p>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-sm text-sc-text-bright mb-2">
            {recovery.map((c) => <span key={c}>{c}</span>)}
          </div>
          <div className="flex items-center gap-2">
            <CopyButton value={recovery.join("\n")} label="Copy all" />
            <button onClick={() => { setRecovery([]); setMode("idle"); setMsg(null) }} className={btnPrimary}>I have saved these</button>
          </div>
        </div>
      )}

      {!enabled && mode === "idle" && (
        <button onClick={beginSetup} disabled={busy} className={btnPrimary}>{busy && <Loader2 size={14} className="animate-spin" />} Enable two-factor authentication</button>
      )}

      {!enabled && mode === "verify" && setupData && (
        <div className="space-y-3">
          <div>
            <p className="text-xs text-sc-muted mb-1">1. Add this account to your authenticator app (Google Authenticator, Authy, 1Password). Scan or paste the key:</p>
            <div className="flex items-center gap-2 flex-wrap">
              <code className="text-xs bg-sc-bg border border-sc-border rounded px-2 py-1 text-sc-text-bright break-all font-mono">{setupData.secret}</code>
              <CopyButton value={setupData.secret} label="Copy key" />
              <CopyButton value={setupData.otpauth_uri} label="Copy setup link" />
            </div>
          </div>
          <div>
            <p className="text-xs text-sc-muted mb-1">2. Enter the 6-digit code it shows:</p>
            <div className="flex items-center gap-2">
              <input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="123456" inputMode="numeric" className={`${inputCls} max-w-[140px] font-mono tracking-widest`} />
              <button onClick={enable} disabled={busy || code.trim().length !== 6} className={btnPrimary}>{busy && <Loader2 size={14} className="animate-spin" />} Verify and enable</button>
              <button onClick={() => { setMode("idle"); setSetupData(null); setCode("") }} className={btnGhost}>Cancel</button>
            </div>
          </div>
          <Msg msg={msg} />
        </div>
      )}

      {enabled && mode !== "recovery" && (
        <div className="space-y-2 max-w-xs">
          <p className="text-xs text-sc-muted">Enter your PIN to manage 2FA:</p>
          <input type="password" inputMode="numeric" placeholder="PIN" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 6))} className={inputCls} />
          <div className="flex items-center gap-2">
            <button onClick={regen} disabled={busy || pin.length < 4} className={btnGhost}><RefreshCw size={13} /> Regenerate recovery codes</button>
            <button onClick={disable} disabled={busy || pin.length < 4} className="px-3 py-1.5 rounded bg-red-600/20 hover:bg-red-600/30 text-red-400 text-sm border border-red-600/30 disabled:opacity-50">Disable 2FA</button>
          </div>
          <Msg msg={msg} />
        </div>
      )}
    </Card>
  )
}

// ─── Single Sign-On (Google) ─────────────────────────────────────────────────

function SsoCard({ refresh }: { refresh: () => void }) {
  const [cfg, setCfg] = useState<SsoConfig | null>(null)
  const [clientId, setClientId] = useState("")
  const [clientSecret, setClientSecret] = useState("")
  const [emails, setEmails] = useState("")
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ type: "ok" | "err"; text: string } | null>(null)

  const load = useCallback(() => {
    apiFetch<SsoConfig>("/v1/account/sso").then((c) => {
      setCfg(c); setClientId(c.google_client_id ?? ""); setEmails((c.google_allowed_emails ?? []).join("\n"))
    }).catch(() => {})
  }, [])
  useEffect(() => { load() }, [load])

  const saveCfg = async (extra: Partial<{ google_oauth_enabled: boolean }> = {}) => {
    setBusy(true); setMsg(null)
    try {
      const body: Record<string, unknown> = {
        google_client_id: clientId.trim() || null,
        google_allowed_emails: emails.split(/[\n,]/).map((e) => e.trim()).filter(Boolean),
        ...extra,
      }
      if (clientSecret.trim()) body.google_client_secret = clientSecret.trim()
      const c = await apiFetch<SsoConfig>("/v1/account/sso", { method: "PUT", body: JSON.stringify(body) })
      setCfg(c); setClientSecret(""); refresh()
      setMsg({ type: "ok", text: "SSO settings saved" })
    } catch (err) { setMsg({ type: "err", text: err instanceof Error ? err.message : "Failed" }) }
    finally { setBusy(false) }
  }

  return (
    <Card
      icon={<Globe size={14} />}
      title="Single sign-on (Google)"
      desc="Let an allowlisted Google account sign in. Create an OAuth 2.0 Web client in Google Cloud Console, then paste its credentials here."
    >
      <div className="mb-3 flex items-center gap-2">
        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${cfg?.google_oauth_enabled ? "bg-emerald-500/15 text-emerald-400" : cfg?.google_oauth_configured ? "bg-amber-500/15 text-amber-400" : "bg-sc-border-strong/40 text-sc-muted"}`}>
          {cfg?.google_oauth_enabled ? "Enabled" : cfg?.google_oauth_configured ? "Configured, disabled" : "Not configured"}
        </span>
      </div>

      {cfg && (
        <div className="mb-3 text-xs text-sc-muted">
          <span className="block mb-1">Authorized redirect URI (register this in Google Cloud Console):</span>
          <div className="flex items-center gap-2">
            <code className="text-xs bg-sc-bg border border-sc-border rounded px-2 py-1 text-sc-text-bright break-all">{cfg.redirect_uri}</code>
            <CopyButton value={cfg.redirect_uri} />
          </div>
        </div>
      )}

      <div className="space-y-3">
        <label className="block">
          <span className="block text-[11px] text-sc-dim mb-1">Client ID</span>
          <input className={inputCls} value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="xxxxx.apps.googleusercontent.com" />
        </label>
        <label className="block">
          <span className="block text-[11px] text-sc-dim mb-1">Client secret {cfg?.google_oauth_configured && <span className="text-sc-meta">(stored; leave blank to keep)</span>}</span>
          <input className={inputCls} type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} placeholder={cfg?.google_oauth_configured ? "••••••••" : "GOCSPX-..."} autoComplete="off" />
        </label>
        <label className="block">
          <span className="block text-[11px] text-sc-dim mb-1">Allowed emails (one per line)</span>
          <textarea className={`${inputCls} font-mono`} rows={2} value={emails} onChange={(e) => setEmails(e.target.value)} placeholder="you@gmail.com" />
        </label>
        <div className="flex items-center gap-4">
          <button onClick={() => saveCfg()} disabled={busy} className={btnPrimary}>{busy && <Loader2 size={14} className="animate-spin" />} Save</button>
          <div className="flex items-center gap-2">
            <span className="text-xs text-sc-muted">Enable sign-in</span>
            <Switch checked={!!cfg?.google_oauth_enabled} onCheckedChange={(v) => saveCfg({ google_oauth_enabled: v })} ariaLabel="Enable Google sign-in" />
          </div>
        </div>
        <Msg msg={msg} />
      </div>
    </Card>
  )
}

// ─── Remote Access ───────────────────────────────────────────────────────────

function RemoteCard() {
  const origin = typeof window !== "undefined" ? window.location.origin : ""
  return (
    <Card
      icon={<Globe size={14} />}
      title="Remote access"
      desc="How you reach this dashboard from outside the local network."
    >
      <div className="space-y-3 text-sm">
        <div>
          <span className="block text-[11px] text-sc-dim mb-1">This dashboard is currently served at</span>
          <div className="flex items-center gap-2">
            <code className="text-xs bg-sc-bg border border-sc-border rounded px-2 py-1 text-sc-text-bright break-all">{origin}</code>
            <CopyButton value={origin} />
          </div>
        </div>
        <p className="text-xs text-sc-dim leading-relaxed">
          For secure access away from home, reach SandCastles over your private Tailscale network (its MagicDNS hostname presents a trusted certificate), or expose it behind your own reverse proxy. To silence certificate warnings on a device, install the SandCastles certificate.
        </p>
        <a href="/v1/cert" download="sandcastles.crt" className={btnGhost}><Download size={13} /> Download certificate</a>
      </div>
    </Card>
  )
}

// ─── Page ────────────────────────────────────────────────────────────────────

/** Account & Security cards. Exported so the Settings page can render them
 *  inline (Account and Settings are combined under Settings). `heading`
 *  controls whether the section title is shown (Settings supplies its own
 *  page title, so it hides this one). */
export function AccountSecuritySection({ heading = true, showProfile = true }: { heading?: boolean; showProfile?: boolean }) {
  const [security, setSecurity] = useState<SecurityState | null>(null)
  const refresh = useCallback(() => { apiFetch<SecurityState>("/v1/account/security").then(setSecurity).catch(() => {}) }, [])
  useEffect(() => { refresh() }, [refresh])

  return (
    <div className="space-y-6">
      {heading && (
        <div>
          <h2 className="text-xl font-bold text-white">Account &amp; Security</h2>
          <p className="text-sm text-sc-dim mt-1">Manage your profile, credentials, two-factor authentication, single sign-on, and remote access.</p>
        </div>
      )}
      {showProfile && <ProfileCard />}
      <CredentialsCard />
      <TwoFactorCard state={security} refresh={refresh} />
      <SsoCard refresh={refresh} />
      <RemoteCard />
    </div>
  )
}

export default function Account() {
  return (
    <div className="max-w-2xl space-y-6">
      <h1 className="text-2xl font-bold text-white">Account &amp; Security</h1>
      <AccountSecuritySection heading={false} />
    </div>
  )
}
