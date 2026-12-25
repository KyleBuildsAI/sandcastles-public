import { useState, useEffect, useMemo, useRef } from "react"
import { Link } from "react-router-dom"
import { useAuth } from "../lib/auth"
import { useStatus } from "../hooks/useTasks"
import { apiFetch } from "../lib/api"
import { isPushSupported, subscribeToPush, getCurrentSubscription, unsubscribeFromPush, type PushResult, type PushError } from "../lib/push"
import { CheckCircle, XCircle, Loader2, Bell, Download, Smartphone, Monitor, Palette, Type, Droplet, Sparkles, EyeOff, Eye, Pencil, Sun, Moon, Lock, Wallet, Mail, User, ArrowRight } from "../components/lucide"
import Switch from "../components/ui/Switch"
import ProfilePanel from "../components/ProfilePanel"
import { TechStackSection, SecurityPrivacySection } from "../components/settings/AboutSandCastles"
import { useSettingField, type SavedTheme } from "../hooks/useSettings"
import BackgroundPicker from "../components/BackgroundPicker"
import { useViewportIsMobile } from "../hooks/useIsMobile"
import { UI_FONTS, MONO_FONTS, applyFonts, DEFAULT_UI_FONT_KEY, DEFAULT_MONO_FONT_KEY } from "../lib/fonts"
import { ACCENT_PRESETS, applyAccent, DEFAULT_ACCENT } from "../lib/accent"
import { THEMES, THEME_TOKEN_NAMES, applyThemeTokens, applyThemeObject, isValidCustomTheme, getTheme, makeTintedTokens, CUSTOM_THEME_KEY, TINTED_THEME_KEY, DEFAULT_THEME_KEY, type CustomTheme } from "../lib/themes"
import { AccountSecuritySection } from "./Account"

// Fallback provenance for an AI-generated theme. The generate endpoint
// (routes/appearance.ts) now returns the concrete model it resolved the
// "balanced" tier to, and we record that; this tier string is only used when
// the response omits a model (older API / back-compat).
const THEME_GEN_MODEL = "balanced"

/** Stable id for a saved theme; randomUUID in a secure context, else a fallback. */
function newThemeId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID()
  } catch { /* fall through */ }
  return `t_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/** True when two themes paint the same surfaces + accent (label ignored), used
 *  to detect which saved entry is currently active and to dedupe migration. */
function sameThemePaint(a: CustomTheme | null | undefined, b: CustomTheme | null | undefined): boolean {
  if (!a || !b) return false
  if (a.accent.toLowerCase() !== b.accent.toLowerCase()) return false
  return THEME_TOKEN_NAMES.every((n) => (a.tokens[n] ?? "").toLowerCase() === (b.tokens[n] ?? "").toLowerCase())
}

const inputCls = "w-full bg-sc-bg border border-sc-border rounded px-2 py-1.5 text-sm text-sc-text-bright focus:outline-none focus:border-sc-border-strong"

function DisplaySection() {
  const [forceMobileLayout, setForceMobileLayout] = useSettingField("forceMobileLayout")
  const [forceDesktopLayout, setForceDesktopLayout] = useSettingField("forceDesktopLayout")
  // Hardware/viewport signal - ignores the user's overrides. We use
  // this (not useIsMobile) to pick which toggle to show: the only
  // useful flip on a wide viewport is "go mobile"; on a narrow one,
  // "go desktop". Showing both would clutter and confuse.
  const viewportIsMobile = useViewportIsMobile()

  // When the visible toggle flips on, clear the OTHER stored flag so
  // re-resizing later doesn't leave a stale override active. (Example:
  // user on a desktop turns on Force-mobile, then drags the window to
  // phone-width - without this clear, both flags could end up set.)
  const enableMobile = (v: boolean) => {
    setForceMobileLayout(v)
    if (v) setForceDesktopLayout(false)
  }
  const enableDesktop = (v: boolean) => {
    setForceDesktopLayout(v)
    if (v) setForceMobileLayout(false)
  }

  return (
    <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
      <h2 className="text-sm font-medium text-sc-muted mb-3 flex items-center gap-1.5">
        <Smartphone size={14} /> Display
      </h2>

      {viewportIsMobile ? (
        <div className="flex items-start gap-4">
          <Monitor size={16} className="text-sc-dim mt-0.5 shrink-0" />
          <div className="flex-1 min-w-0">
            <label htmlFor="force-desktop-toggle" className="block text-sm font-medium text-white">
              Use desktop layout
            </label>
            <p className="text-xs text-sc-dim mt-0.5 leading-relaxed">
              Render the full sidebar UI on this phone. Pinch to zoom and pan as needed. Off = auto-detected mobile bottom-nav.
            </p>
          </div>
          <Switch
            id="force-desktop-toggle"
            checked={forceDesktopLayout}
            onCheckedChange={enableDesktop}
            ariaLabel="Use desktop layout"
          />
        </div>
      ) : (
        <div className="flex items-start gap-4">
          <Smartphone size={16} className="text-sc-dim mt-0.5 shrink-0" />
          <div className="flex-1 min-w-0">
            <label htmlFor="force-mobile-toggle" className="block text-sm font-medium text-white">
              Use mobile layout
            </label>
            <p className="text-xs text-sc-dim mt-0.5 leading-relaxed">
              Render the phone-style bottom nav on this desktop. Useful for testing or when running the dashboard on a tablet. Off = full sidebar UI.
            </p>
          </div>
          <Switch
            id="force-mobile-toggle"
            checked={forceMobileLayout}
            onCheckedChange={enableMobile}
            ariaLabel="Use mobile layout"
          />
        </div>
      )}
    </div>
  )
}

function PushSection() {
  const [pushState, setPushState] = useState<"idle" | "subscribing" | "subscribed" | "error">("idle")
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<PushError | null>(null)
  const [permission, setPermission] = useState<NotificationPermission | null>(null)
  const supported = isPushSupported()

  useEffect(() => {
    if (!supported) return
    setPermission(Notification.permission)
    getCurrentSubscription().then((sub) => {
      if (sub) setPushState("subscribed")
    })
  }, [supported])

  const handleEnable = async () => {
    setPushState("subscribing")
    setErrorMsg(null)
    setErrorCode(null)
    const result: PushResult = await subscribeToPush()
    if (result.ok) {
      setPushState("subscribed")
      setPermission(Notification.permission)
    } else {
      setPushState("error")
      setErrorMsg(result.message ?? `Failed: ${result.error}`)
      setErrorCode(result.error ?? null)
      if (typeof Notification !== "undefined") setPermission(Notification.permission)
    }
  }

  const handleDisable = async () => {
    await unsubscribeFromPush()
    setPushState("idle")
    setErrorMsg(null)
    setErrorCode(null)
  }

  return (
    <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
      <h2 className="text-sm font-medium text-sc-muted mb-3">Push Notifications</h2>
      {!supported ? (
        <p className="text-sm text-sc-dim">Push notifications are not supported in this browser.</p>
      ) : pushState === "subscribed" ? (
        <div>
          <div className="flex items-center gap-2 text-sm text-green-400 mb-2"><Bell size={14} /> Notifications enabled</div>
          <button onClick={handleDisable} className="text-xs text-sc-muted hover:text-sc-text-bright underline">Disable</button>
        </div>
      ) : (
        <div>
          <button
            onClick={handleEnable}
            disabled={pushState === "subscribing"}
            className="flex items-center gap-2 px-3 py-1.5 rounded bg-sc-accent hover:bg-sc-accent-strong disabled:opacity-50 text-white text-sm"
          >
            {pushState === "subscribing" ? <Loader2 size={14} className="animate-spin" /> : <Bell size={14} />}
            Enable Notifications
          </button>
          {permission === "denied" && (
            <p className="text-yellow-400 text-xs mt-2 max-w-md">
              Browser permission is denied. Enable in your browser settings (look for the lock icon in the address bar) and reload.
            </p>
          )}
          {pushState === "error" && errorCode === "cert_untrusted" && (
            <CertUntrustedHelp onRetry={handleEnable} />
          )}
          {pushState === "error" && errorMsg && errorCode !== "cert_untrusted" && (
            <div className="text-red-400 text-xs mt-2 max-w-md">
              <div className="font-medium">Failed to enable notifications</div>
              <div className="text-red-300 mt-1">{errorMsg}</div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function CertUntrustedHelp({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="mt-3 max-w-2xl">
      <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-sm text-red-400 mb-3">
        <div className="font-medium">Push notifications need a trusted certificate.</div>
        <div className="text-red-300 text-xs mt-1">
          Your browser blocked the service worker registration because the SandCastles TLS certificate
          isn't trusted by your operating system. Install it once and you're done.
        </div>
      </div>
      <a
        href="/v1/cert"
        download="sandcastles.crt"
        className="inline-flex items-center gap-2 px-3 py-1.5 rounded bg-sc-accent hover:bg-sc-accent-strong text-white text-sm mb-3"
      >
        <Download size={14} /> Download certificate
      </a>
      <details className="rounded-lg border border-sc-border bg-sc-bg/50 p-2 mb-2">
        <summary className="text-xs font-medium text-sc-text-secondary cursor-pointer">macOS</summary>
        <ol className="text-xs text-sc-muted list-decimal list-inside mt-2 space-y-1">
          <li>Open <span className="text-sc-text-bright">Keychain Access</span></li>
          <li>File → Import Items → select <span className="text-sc-text-bright">sandcastles.crt</span></li>
          <li>Choose the <span className="text-sc-text-bright">System</span> keychain</li>
          <li>Double-click the imported certificate</li>
          <li>Expand <span className="text-sc-text-bright">Trust</span> and set "When using this certificate" to <span className="text-sc-text-bright">Always Trust</span></li>
          <li>Restart your browser</li>
        </ol>
      </details>
      <details className="rounded-lg border border-sc-border bg-sc-bg/50 p-2 mb-2">
        <summary className="text-xs font-medium text-sc-text-secondary cursor-pointer">Windows</summary>
        <ol className="text-xs text-sc-muted list-decimal list-inside mt-2 space-y-1">
          <li>Right-click <span className="text-sc-text-bright">sandcastles.crt</span> → <span className="text-sc-text-bright">Install Certificate</span></li>
          <li>Store Location: <span className="text-sc-text-bright">Local Machine</span></li>
          <li>Place all certificates in: <span className="text-sc-text-bright">Trusted Root Certification Authorities</span></li>
          <li>Finish, accept the security warning</li>
          <li>Restart your browser</li>
        </ol>
      </details>
      <details className="rounded-lg border border-sc-border bg-sc-bg/50 p-2 mb-3">
        <summary className="text-xs font-medium text-sc-text-secondary cursor-pointer">Linux</summary>
        <pre className="text-xs text-sc-muted mt-2 whitespace-pre-wrap">{`sudo cp sandcastles.crt /usr/local/share/ca-certificates/sandcastles.crt
sudo update-ca-certificates`}</pre>
        <p className="text-xs text-sc-dim mt-1">For Chrome/Chromium specifically, you may also need:</p>
        <pre className="text-xs text-sc-muted mt-1 whitespace-pre-wrap">{`certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n SandCastles -i sandcastles.crt`}</pre>
      </details>
      <button
        onClick={onRetry}
        className="inline-flex items-center gap-2 px-3 py-1.5 rounded bg-sc-border-strong hover:bg-sc-meta text-sc-text-strong text-sm"
      >
        Test again
      </button>
    </div>
  )
}

function AppearanceSection() {
  const [uiFontKey, setUiFontKey] = useSettingField("uiFontKey")
  const [monoFontKey, setMonoFontKey] = useSettingField("monoFontKey")
  const [accentColor, setAccentColor] = useSettingField("accentColor")
  const [themeKey, setThemeKey] = useSettingField("themeKey")
  const [customTheme, setCustomTheme] = useSettingField("customTheme")
  const [savedThemes, setSavedThemes] = useSettingField("savedThemes")
  const [prompt, setPrompt] = useState("")
  const [genBusy, setGenBusy] = useState(false)
  const [genError, setGenError] = useState<string | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editLabel, setEditLabel] = useState("")
  // Set by Enter/Escape so the input's onBlur (which fires as it unmounts) does
  // not re-commit with a stale/cleared label after an explicit commit/cancel.
  const skipBlurRef = useRef(false)

  const selectCls = "bg-sc-bg border border-sc-border rounded px-2 py-1.5 text-sm text-sc-text-bright shrink-0 focus:outline-none focus:border-sc-border-strong"

  const pickUi = (key: string) => { setUiFontKey(key); applyFonts({ uiFontKey: key }) }
  const pickMono = (key: string) => { setMonoFontKey(key); applyFonts({ monoFontKey: key }) }
  const pickAccent = (color: string) => {
    setAccentColor(color)
    applyAccent(color)
    // Tinted mode is derived from the accent - repaint its surfaces to match.
    if (themeKey === TINTED_THEME_KEY) applyThemeObject(makeTintedTokens(color))
  }
  // Applying a theme (preset or custom) paints its surfaces and adopts its
  // accent, saved so the user can still override it afterward.
  const applyThemeChoice = (key: string, accent: string, tokens?: Record<string, string>) => {
    setThemeKey(key)
    if (tokens) applyThemeObject(tokens); else applyThemeTokens(key)
    setAccentColor(accent)
    applyAccent(accent)
  }
  const pickTheme = (key: string) => applyThemeChoice(key, getTheme(key).accent)

  // Appearance mode: Dark / Light / Tinted. "daylight" = light; "tinted" = a
  // dark theme washed with the current accent; everything else = a dark theme.
  // Switching to Light/Tinted remembers the last plain-dark theme so Dark
  // restores it (not just the default).
  const LIGHT_THEME_KEY = "daylight"
  const mode: "dark" | "light" | "tinted" =
    themeKey === LIGHT_THEME_KEY ? "light" : themeKey === TINTED_THEME_KEY ? "tinted" : "dark"
  const lastDarkRef = useRef<string>(mode === "dark" ? themeKey : DEFAULT_THEME_KEY)
  if (mode === "dark" && themeKey !== CUSTOM_THEME_KEY) lastDarkRef.current = themeKey
  const setMode = (next: "dark" | "light" | "tinted") => {
    // Switch only the surface tokens; KEEP the user's chosen accent (a theme
    // pick would reset it). Re-apply the accent so it survives the repaint.
    if (next === "tinted") {
      setThemeKey(TINTED_THEME_KEY)
      applyThemeObject(makeTintedTokens(accentColor))
    } else {
      const key = next === "light" ? LIGHT_THEME_KEY : (lastDarkRef.current || DEFAULT_THEME_KEY)
      setThemeKey(key)
      applyThemeTokens(key)
    }
    applyAccent(accentColor)
  }

  // Which saved theme (if any) is currently active: matched by paint, since the
  // active custom slot (customTheme) is a copy of the selected entry.
  const activeSavedId = useMemo(
    () => (themeKey === CUSTOM_THEME_KEY ? savedThemes.find((t) => sameThemePaint(t, customTheme))?.id ?? null : null),
    [themeKey, savedThemes, customTheme],
  )
  const hiddenCount = savedThemes.filter((t) => t.hidden).length
  const visibleThemes = savedThemes.filter((t) => showHidden || !t.hidden)

  // Activate a saved theme: copy it into the active custom slot (so themeInit
  // repaints it pre-paint on reload) and apply tokens + accent live.
  const activateSaved = (t: SavedTheme) => {
    setCustomTheme({ label: t.label, accent: t.accent, tokens: t.tokens })
    applyThemeChoice(CUSTOM_THEME_KEY, t.accent, t.tokens)
  }
  // Soft hide / un-hide (entry stays in the array; mirrors the assistants flag).
  const setThemeHidden = (id: string, hidden: boolean) =>
    setSavedThemes(savedThemes.map((t) => (t.id === id ? { ...t, hidden } : t)))
  const startRename = (t: SavedTheme) => { setEditingId(t.id); setEditLabel(t.label) }
  const cancelRename = () => { setEditingId(null); setEditLabel("") }
  const commitRename = (id: string) => {
    const label = editLabel.trim().slice(0, 40) || "AI Theme"
    setSavedThemes(savedThemes.map((t) => (t.id === id ? { ...t, label } : t)))
    // Keep the active mirror's label in sync so the highlight + label agree.
    if (activeSavedId === id && customTheme) setCustomTheme({ ...customTheme, label })
    setEditingId(null); setEditLabel("")
  }

  // One-time migration: fold a pre-library single customTheme into savedThemes
  // so it stays selectable (the old single custom tile is replaced by the list).
  const migratedRef = useRef(false)
  useEffect(() => {
    if (migratedRef.current) return
    migratedRef.current = true
    if (customTheme && isValidCustomTheme(customTheme) && !savedThemes.some((t) => sameThemePaint(t, customTheme))) {
      setSavedThemes([
        ...savedThemes,
        { label: customTheme.label, accent: customTheme.accent, tokens: customTheme.tokens, id: newThemeId(), model: "unknown", hidden: false, createdAt: Date.now() },
      ])
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Generate a theme from a natural-language prompt (LLM, server-validated),
  // apply it live, and APPEND it to the saved library (never clobber the prior).
  const generateTheme = async () => {
    const text = prompt.trim()
    if (!text || genBusy) return
    setGenBusy(true); setGenError(null)
    try {
      const theme = await apiFetch<CustomTheme & { model?: string }>("/v1/appearance/generate-theme", {
        method: "POST",
        body: JSON.stringify({ prompt: text }),
      })
      if (!isValidCustomTheme(theme)) throw new Error("the generated theme was incomplete; try again")
      const entry: SavedTheme = {
        label: theme.label, accent: theme.accent, tokens: theme.tokens,
        id: newThemeId(), model: theme.model?.trim() || THEME_GEN_MODEL, hidden: false, createdAt: Date.now(),
      }
      setSavedThemes([...savedThemes, entry])
      setCustomTheme({ label: theme.label, accent: theme.accent, tokens: theme.tokens })
      applyThemeChoice(CUSTOM_THEME_KEY, theme.accent, theme.tokens)
      setPrompt("")
    } catch (err) {
      setGenError(err instanceof Error ? err.message : "Failed to generate a theme")
    } finally {
      setGenBusy(false)
    }
  }
  const resetAppearance = () => {
    setUiFontKey(DEFAULT_UI_FONT_KEY)
    setMonoFontKey(DEFAULT_MONO_FONT_KEY)
    setAccentColor(DEFAULT_ACCENT)
    setThemeKey(DEFAULT_THEME_KEY)
    applyThemeTokens(DEFAULT_THEME_KEY)
    applyFonts({ uiFontKey: DEFAULT_UI_FONT_KEY, monoFontKey: DEFAULT_MONO_FONT_KEY })
    applyAccent(DEFAULT_ACCENT)
  }

  return (
    <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
      <h2 className="text-sm font-medium text-sc-muted mb-3 flex items-center gap-1.5">
        <Palette size={14} /> Appearance
      </h2>
      <div className="space-y-4">
        {/* Dark / Light / Tinted mode - a quick switch that maps to a theme;
            the full theme grid below stays available. Tinted = a dark theme
            washed with the current accent. */}
        <div>
          <label className="block text-sm font-medium text-white mb-1">Mode</label>
          <div className="inline-flex rounded-lg border border-sc-border-strong overflow-hidden" role="radiogroup" aria-label="Appearance mode">
            {([
              { key: "dark", label: "Dark", Icon: Moon },
              { key: "light", label: "Light", Icon: Sun },
              { key: "tinted", label: "Tinted", Icon: Droplet },
            ] as const).map(({ key, label, Icon }, i) => (
              <button
                key={key}
                type="button"
                role="radio"
                aria-checked={mode === key}
                onClick={() => setMode(key)}
                className={`flex items-center gap-1.5 px-4 py-1.5 text-sm ${i > 0 ? "border-l border-sc-border-strong" : ""} ${mode === key ? "bg-sc-accent text-white" : "bg-sc-surface text-sc-muted hover:text-sc-text"}`}
              >
                <Icon size={14} /> {label}
              </button>
            ))}
          </div>
        </div>
        <div>
          <label className="block text-sm font-medium text-white mb-0.5">Theme</label>
          <p className="text-xs text-sc-dim mb-2 leading-relaxed">
            Repaints the whole app, including the sidebar and every category. Status colors stay fixed so success and error always read the same.
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2" role="radiogroup" aria-label="Theme">
            {THEMES.map((t) => {
              const selected = themeKey === t.key
              return (
                <button
                  key={t.key}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => pickTheme(t.key)}
                  title={t.label}
                  className={`relative rounded-lg border p-2 text-left transition-shadow focus:outline-none ${selected ? "border-white ring-1 ring-white" : "border-sc-border-strong hover:border-sc-dim"}`}
                  style={{ background: t.tokens.bg }}
                >
                  <div className="flex items-center gap-1 mb-1.5">
                    <span className="w-3 h-3 rounded-full shrink-0" style={{ background: t.tokens.surface, border: `1px solid ${t.tokens["border-strong"]}` }} />
                    <span className="w-3 h-3 rounded-full shrink-0" style={{ background: t.accent }} />
                    <span className="flex-1 h-1.5 rounded-full" style={{ background: t.tokens.elevated }} />
                  </div>
                  <div className="text-[11px] font-medium truncate" style={{ color: t.tokens.text }}>{t.label}</div>
                </button>
              )
            })}
          </div>
        </div>

        <div>
          <label htmlFor="ai-theme" className="text-sm font-medium text-white mb-0.5 flex items-center gap-1.5">
            <Sparkles size={13} /> Generate a theme with AI
          </label>
          <p className="text-xs text-sc-dim mb-2 leading-relaxed">
            Describe a mood or palette and the AI builds a matching dark theme (validated for contrast). It is saved as your Custom theme above.
          </p>
          <div className="flex items-center gap-2">
            <input
              id="ai-theme"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") void generateTheme() }}
              disabled={genBusy}
              maxLength={300}
              placeholder="calm ocean at dusk, cyberpunk neon, warm autumn…"
              className="flex-1 min-w-0 bg-sc-bg border border-sc-border rounded px-2.5 py-1.5 text-sm text-sc-text placeholder:text-sc-meta focus:outline-none focus:border-sc-accent"
            />
            <button
              type="button"
              onClick={() => void generateTheme()}
              disabled={genBusy || !prompt.trim()}
              className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-sm font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50"
            >
              {genBusy ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
              {genBusy ? "Generating…" : "Generate"}
            </button>
          </div>
          {genError && <p className="text-xs text-sc-error mt-1.5">{genError}</p>}
        </div>

        <div>
          <div className="flex items-center justify-between mb-1.5">
            <label className="text-sm font-medium text-white">Saved themes</label>
            {hiddenCount > 0 && (
              <button
                type="button"
                onClick={() => setShowHidden((v) => !v)}
                className="text-xs text-sc-muted hover:text-sc-text-bright"
              >
                {showHidden ? "Hide hidden" : `Show hidden (${hiddenCount})`}
              </button>
            )}
          </div>
          {visibleThemes.length === 0 ? (
            <p className="text-xs text-sc-dim">No saved themes yet. Generate one above to start your library.</p>
          ) : (
            <ul className="space-y-1.5" data-testid="saved-themes">
              {visibleThemes.map((t) => {
                const active = t.id === activeSavedId
                const editing = editingId === t.id
                return (
                  <li
                    key={t.id}
                    className={`flex items-center gap-2 rounded-lg border p-1.5 ${active ? "border-white" : "border-sc-border"} ${t.hidden ? "opacity-60" : ""}`}
                  >
                    <button
                      type="button"
                      onClick={() => activateSaved(t)}
                      title={`Apply ${t.label}`}
                      aria-label={`Apply theme ${t.label}`}
                      className="flex items-center gap-1 shrink-0 rounded p-1 focus:outline-none"
                      style={{ background: t.tokens.bg }}
                    >
                      <span className="w-3.5 h-3.5 rounded-full" style={{ background: t.tokens.surface, border: `1px solid ${t.tokens["border-strong"]}` }} />
                      <span className="w-3.5 h-3.5 rounded-full" style={{ background: t.accent }} />
                    </button>

                    {editing ? (
                      <input
                        autoFocus
                        value={editLabel}
                        maxLength={40}
                        onChange={(e) => setEditLabel(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") { skipBlurRef.current = true; commitRename(t.id) }
                          else if (e.key === "Escape") { skipBlurRef.current = true; cancelRename() }
                        }}
                        onBlur={() => { if (skipBlurRef.current) { skipBlurRef.current = false; return } commitRename(t.id) }}
                        aria-label={`Rename ${t.label}`}
                        className="flex-1 min-w-0 bg-sc-bg border border-sc-border rounded px-2 py-1 text-sm text-sc-text focus:outline-none focus:border-sc-accent"
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => activateSaved(t)}
                        className="flex-1 min-w-0 text-left text-sm text-sc-text-bright truncate"
                        title={t.label}
                      >
                        {t.label}
                      </button>
                    )}

                    <span
                      className="shrink-0 text-[10px] px-1.5 py-0.5 rounded bg-sc-elevated text-sc-muted border border-sc-border"
                      title={`Generated by ${t.model}`}
                    >
                      {t.model}
                    </span>
                    {active && <span className="shrink-0 text-[10px] text-sc-accent font-medium">Active</span>}

                    {!editing && (
                      <button
                        type="button"
                        onClick={() => startRename(t)}
                        title="Rename"
                        aria-label={`Rename ${t.label}`}
                        className="shrink-0 p-1 rounded text-sc-dim hover:text-sc-text-bright"
                      >
                        <Pencil size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setThemeHidden(t.id, !t.hidden)}
                      title={t.hidden ? "Un-hide" : "Hide"}
                      aria-label={t.hidden ? `Un-hide ${t.label}` : `Hide ${t.label}`}
                      className="shrink-0 p-1 rounded text-sc-dim hover:text-sc-text-bright"
                    >
                      {t.hidden ? <Eye size={13} /> : <EyeOff size={13} />}
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        <div className="flex items-start gap-4">
          <Type size={16} className="text-sc-dim mt-0.5 shrink-0" />
          <div className="flex-1 min-w-0">
            <label htmlFor="ui-font" className="block text-sm font-medium text-white">Interface font</label>
            <p className="text-xs text-sc-dim mt-0.5 leading-relaxed">
              Font used across the dashboard. Uses fonts already installed on your device, so nothing is downloaded.
            </p>
          </div>
          <select id="ui-font" value={uiFontKey} onChange={(e) => pickUi(e.target.value)} className={selectCls} aria-label="Interface font">
            {UI_FONTS.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
          </select>
        </div>

        <div className="flex items-start gap-4">
          <Type size={16} className="text-sc-dim mt-0.5 shrink-0" />
          <div className="flex-1 min-w-0">
            <label htmlFor="mono-font" className="block text-sm font-medium text-white">Monospace font</label>
            <p className="text-xs text-sc-dim mt-0.5 leading-relaxed">
              Font for code blocks and terminal output.
            </p>
          </div>
          <select id="mono-font" value={monoFontKey} onChange={(e) => pickMono(e.target.value)} className={selectCls} aria-label="Monospace font">
            {MONO_FONTS.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
          </select>
        </div>

        <div className="flex items-start gap-4">
          <Droplet size={16} className="text-sc-dim mt-0.5 shrink-0" />
          <div className="flex-1 min-w-0">
            <label className="block text-sm font-medium text-white">Accent color</label>
            <p className="text-xs text-sc-dim mt-0.5 leading-relaxed">
              Used for buttons, links, and active highlights across the app.
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0" data-testid="accent-swatches">
            {ACCENT_PRESETS.map((p) => (
              <button
                key={p.value}
                type="button"
                onClick={() => pickAccent(p.value)}
                title={p.label}
                aria-label={p.label}
                className={`w-5 h-5 rounded-full border ${accentColor.toLowerCase() === p.value.toLowerCase() ? "border-white" : "border-sc-border-strong"}`}
                style={{ backgroundColor: p.value }}
              />
            ))}
            <input
              type="color"
              value={accentColor}
              onChange={(e) => pickAccent(e.target.value)}
              aria-label="Custom accent color"
              title="Custom color"
              className="w-6 h-6 p-0 border border-sc-border-strong rounded bg-transparent cursor-pointer shrink-0"
            />
          </div>
        </div>

        <div className="pt-1 border-t border-sc-border">
          <BackgroundPicker />
        </div>

        <button type="button" onClick={resetAppearance} className="text-xs text-sc-muted hover:text-sc-text-bright underline">
          Reset to default
        </button>
      </div>
    </div>
  )
}

// Authentication is ALWAYS required (the old auth-off toggle is retired so
// the stack is safe beyond a trusted LAN). This section now manages the
// admin password: set it the first time, or rotate it by proving the
// current credential.
function SecuritySection() {
  const [status, setStatus] = useState<{ authEnabled: boolean; password_configured?: boolean } | null>(null)
  const [current, setCurrent] = useState("")
  const [next, setNext] = useState("")
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    fetch("/v1/auth/status").then((r) => r.json()).then(setStatus).catch(() => setStatus(null))
  }, [])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true); setErr(null); setMsg(null)
    try {
      const body: Record<string, string> = { password: next }
      if (status?.password_configured) body.current_password = current
      else if (current) body.current_pin = current
      const res = await fetch("/v1/auth/setup-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(body),
      })
      const data = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) throw new Error(data.error || `Failed (${res.status})`)
      setMsg("Password saved. Use it on the login screen from now on.")
      setStatus((s) => (s ? { ...s, password_configured: true } : s))
      setCurrent(""); setNext("")
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  if (!status || !status.authEnabled) return null

  return (
    <section className="rounded-2xl border border-sc-border bg-sc-bg-raised p-5">
      <h2 className="text-sm font-semibold text-white mb-3 flex items-center gap-2">
        <Lock size={14} /> Security
      </h2>
      <p className="text-xs text-sc-dim leading-relaxed mb-3">
        Sign-in is always required. {status.password_configured
          ? "The admin password is set; rotate it below."
          : "No admin password is set yet: the login screen currently accepts the legacy PIN. Set a real password below (the PIN then only confirms tier-3 approvals)."}
      </p>
      <form onSubmit={submit} className="space-y-2 max-w-sm">
        <input
          type="password"
          autoComplete="current-password"
          placeholder={status.password_configured ? "Current password" : "Current PIN"}
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          className="w-full px-3 py-2 rounded-lg bg-sc-bg border border-sc-border text-sm text-white focus:outline-none focus:ring-2 focus:ring-sc-accent"
        />
        <input
          type="password"
          autoComplete="new-password"
          placeholder="New password (min 10 chars, not digits-only)"
          value={next}
          onChange={(e) => setNext(e.target.value)}
          className="w-full px-3 py-2 rounded-lg bg-sc-bg border border-sc-border text-sm text-white focus:outline-none focus:ring-2 focus:ring-sc-accent"
        />
        {err ? <p className="text-xs text-sc-error">{err}</p> : null}
        {msg ? <p className="text-xs text-sc-accent">{msg}</p> : null}
        <button
          type="submit"
          disabled={busy || next.length < 10}
          className="px-3 py-2 rounded-lg bg-sc-accent hover:bg-sc-accent-strong disabled:opacity-50 text-sm text-white"
        >
          {busy ? "Saving..." : status.password_configured ? "Rotate password" : "Set password"}
        </button>
      </form>
    </section>
  )
}

/**
 * Wallet alerts - the email that Wallet Guard uses to notify you when a wallet
 * runs low or hits critical. Stored under the synced "wallet_alert_email"
 * preference key; the API reads it from user_preferences and emails on
 * low/critical threshold crossings.
 */
function WalletAlertsSection() {
  const [email, setEmail] = useState(() => { try { return localStorage.getItem("wallet_alert_email") ?? "" } catch { return "" } })
  const [saved, setSaved] = useState(false)
  const [testing, setTesting] = useState(false)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  const save = () => {
    const v = email.trim()
    // Patched localStorage auto-syncs this to the server (prefsSync allowlist).
    try { if (v) localStorage.setItem("wallet_alert_email", v); else localStorage.removeItem("wallet_alert_email") } catch { /* ignore */ }
    setSaved(true); setTimeout(() => setSaved(false), 1500)
  }

  const sendTest = async () => {
    save()
    setTesting(true); setMsg(null)
    try {
      const r = await apiFetch<{ ok: boolean; sent_to: string }>("/v1/wallets/notify-test", { method: "POST" })
      setMsg({ ok: true, text: `Test email sent to ${r.sent_to} - check your inbox.` })
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Couldn't send test email." })
    } finally { setTesting(false) }
  }

  return (
    <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
      <div className="flex items-center gap-2 mb-1">
        <Wallet size={16} className="text-sc-muted" />
        <h2 className="text-sm font-medium text-white">Wallet alerts</h2>
      </div>
      <p className="text-xs text-sc-dim mb-3 leading-relaxed">
        Email me when a wallet in Wallet Guard runs low or hits a critical balance. Leave blank to disable email alerts (the in-app notification bell still fires).
      </p>
      <label className="text-xs text-sc-dim block mb-1">Email address</label>
      <div className="flex gap-2">
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} onBlur={save}
          placeholder="you@example.com" className={inputCls} />
        <button onClick={save} className="px-3 py-1.5 rounded bg-sc-accent text-white text-sm hover:bg-sc-accent-hover shrink-0">Save</button>
      </div>
      <div className="mt-3 flex items-center gap-3 flex-wrap">
        <button onClick={sendTest} disabled={testing || !email.trim()}
          className="text-sm px-3 py-1.5 rounded border border-sc-border text-sc-text hover:bg-sc-hover disabled:opacity-50 inline-flex items-center gap-1.5">
          {testing ? <Loader2 size={14} className="animate-spin" /> : <Mail size={14} />} Send test email
        </button>
        {saved && <span className="text-xs text-emerald-400 inline-flex items-center gap-1"><CheckCircle size={12} /> Saved</span>}
        {msg && <span className={`text-xs ${msg.ok ? "text-emerald-400" : "text-red-400"}`}>{msg.text}</span>}
      </div>
    </div>
  )
}

export default function Settings() {
  const { logout } = useAuth()
  const { data: status } = useStatus()
  const s = status as Record<string, unknown> | undefined
  const health = s?.health as Record<string, string> | undefined

  // Health check
  const [healthResults, setHealthResults] = useState<Array<{ name: string; status: string; ms: number }> | null>(null)
  const [healthLoading, setHealthLoading] = useState(false)

  const runHealthCheck = async () => {
    setHealthLoading(true)
    const checks = [
      { name: "API", path: "/health" },
      { name: "PostgreSQL", path: "/health/db" },
      { name: "Redis", path: "/health/redis" },
      { name: "LiteLLM", path: "/health/llm" },
    ]
    const results = await Promise.all(checks.map(async (c) => {
      const start = Date.now()
      try {
        const d = await apiFetch<{ status: string }>(c.path)
        return { name: c.name, status: d.status, ms: Date.now() - start }
      } catch {
        return { name: c.name, status: "error", ms: Date.now() - start }
      }
    }))
    setHealthResults(results)
    setHealthLoading(false)
  }

  // PIN change now lives in Account & Security (AccountSecuritySection),
  // which also handles 2FA and "log out all devices" - removed the duplicate.

  return (
    <div className="max-w-2xl space-y-6">
      <h1 className="text-2xl font-bold text-white">Settings</h1>

      {/* Profile - avatar, username, logout (moved here from the sidebar footer) */}
      <section className="rounded-2xl border border-sc-border bg-sc-bg-raised p-5">
        <h2 className="text-sm font-semibold text-white mb-4 flex items-center gap-2"><User size={16} /> Profile</h2>
        <div className="max-w-sm mx-auto">
          <ProfilePanel />
        </div>
      </section>

      {/* Personalization lives in Memory; link there to add what the assistant remembers about you. */}
      <section className="rounded-2xl border border-sc-border bg-sc-bg-raised p-5">
        <h2 className="text-sm font-semibold text-white mb-1 flex items-center gap-2"><Sparkles size={16} className="text-sc-accent" /> Personalization</h2>
        <p className="text-xs text-sc-dim mb-3 leading-relaxed">What the assistant knows and remembers about you, your name, role, and how you like it to communicate, is managed in Memory, so it applies to every conversation.</p>
        <Link to="/memory" className="inline-flex items-center gap-1.5 text-sm text-sc-accent hover:underline">Add or edit in Memory <ArrowRight size={14} /></Link>
      </section>

      {/* Display - mobile layout toggle */}
      <DisplaySection />

      {/* Appearance: interface + monospace font pickers */}
      <AppearanceSection />

      {/* Security - optional login PIN */}
      <SecuritySection />

      {/* Wallet alerts - email address for low-balance notifications */}
      <WalletAlertsSection />

      {/* System info */}
      <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
        <h2 className="text-sm font-medium text-sc-muted mb-3">System Info</h2>
        <div className="grid grid-cols-2 gap-2 text-sm">
          <span className="text-sc-dim">Version</span>
          <span className="text-sc-text-bright">
            {(() => {
              const dashVer = __APP_VERSION__
              const apiVer = (s as { version?: string } | undefined)?.version
              if (!apiVer) return `v${dashVer}`
              if (apiVer === dashVer) return `v${apiVer}`
              return `Dashboard v${dashVer} / API v${apiVer}`
            })()}
          </span>
          <span className="text-sc-dim">Assistants</span><span className="text-sc-text-bright">{String(s?.assistants ?? "...")}</span>
          <span className="text-sc-dim">Skills</span><span className="text-sc-text-bright">{String(s?.skills ?? "...")}</span>
          <span className="text-sc-dim">Tools</span><span className="text-sc-text-bright">{String(s?.tools ?? "...")}</span>
          <span className="text-sc-dim">Total Tasks</span><span className="text-sc-text-bright">{String((s?.tasks as Record<string, number>)?.total ?? "...")}</span>
        </div>
      </div>

      {/* Health check */}
      <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
        <h2 className="text-sm font-medium text-sc-muted mb-3">Health Check</h2>
        {!healthResults && !healthLoading && health && (
          <div className="grid grid-cols-2 gap-2 mb-3 text-sm">
            {Object.entries(health).map(([k, v]) => (
              <div key={k} className="flex items-center gap-2">
                {v === "ok" ? <CheckCircle size={14} className="text-green-500" /> : <XCircle size={14} className="text-red-500" />}
                <span className="text-sc-text-secondary">{k}</span>
              </div>
            ))}
          </div>
        )}
        {healthResults && (
          <div className="space-y-1 mb-3">
            {healthResults.map((r) => (
              <div key={r.name} className="flex items-center justify-between text-sm">
                <div className="flex items-center gap-2">
                  {r.status === "ok" ? <CheckCircle size={14} className="text-green-500" /> : <XCircle size={14} className="text-red-500" />}
                  <span className="text-sc-text-secondary">{r.name}</span>
                </div>
                <span className="text-xs text-sc-dim">{r.ms}ms</span>
              </div>
            ))}
          </div>
        )}
        <button onClick={runHealthCheck} disabled={healthLoading} className="flex items-center gap-2 px-3 py-1.5 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-secondary text-sm">
          {healthLoading ? <Loader2 size={14} className="animate-spin" /> : null}
          Run Health Check
        </button>
      </div>

      {/* Push Notifications */}
      <PushSection />

      {/* Account & Security - merged in from the former Account page. Profile is
          shown at the top of Settings already, so suppress the nested one. */}
      <AccountSecuritySection showProfile={false} />

      {/* Tech stack + security/privacy posture (informational) */}
      <TechStackSection />
      <SecurityPrivacySection />

      {/* Logout */}
      <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
        <h2 className="text-sm font-medium text-sc-muted mb-3">Session</h2>
        <button onClick={logout} className="px-4 py-2 rounded-lg bg-red-600/20 hover:bg-red-600/30 text-red-400 text-sm font-medium border border-red-600/30">Logout</button>
      </div>
    </div>
  )
}
