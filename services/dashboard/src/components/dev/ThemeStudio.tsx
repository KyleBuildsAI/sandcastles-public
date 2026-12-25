import { useEffect, useState, type CSSProperties } from "react"

/**
 * Theme Studio (developer tool, foundation only).
 *
 * A hidden overlay that edits every SandCastles design token live at runtime by
 * writing the CSS custom properties Tailwind v4 emits from the @theme block
 * (src/index.css). Tailwind compiles `--color-sc-*` / `--font-*` into a :root
 * rule and every `bg-sc-*` / `text-sc-*` utility resolves to `var(--color-sc-*)`,
 * so `document.documentElement.style.setProperty(name, value)` retints the app
 * with no rebuild. The working set persists to localStorage and can be exported
 * as a paste-ready @theme block.
 *
 * Gating: compiled into every build but invisible until toggled, so it works on
 * the deployed (static) dashboard without a rebuild. Toggle app-wide with
 * Cmd/Ctrl+Shift+Comma (registered here, not page-scoped); Escape closes it.
 *
 * Out of scope (later prompts): presets, light/dark mode, user-facing theme UI.
 *
 * The panel is styled with FIXED literal colors (never sc-* tokens) on purpose,
 * so it stays legible while you mangle the very tokens it edits.
 */

const LS_KEY = "sc_theme_studio"

type Group = "Surfaces" | "Text" | "Code" | "Brand" | "Fonts"
interface TokenDef { name: string; label: string; group: Group; def: string; kind: "color" | "font" }

// Canonical token set, mirroring src/index.css @theme. `--font-mono` is included
// (it exists at runtime as a Tailwind default; declaring it here makes it a
// first-class, exportable token).
const TOKENS: TokenDef[] = [
  { name: "--color-sc-bg", label: "bg", group: "Surfaces", def: "#0a0a0a", kind: "color" },
  { name: "--color-sc-surface", label: "surface", group: "Surfaces", def: "#18181b", kind: "color" },
  { name: "--color-sc-elevated", label: "elevated", group: "Surfaces", def: "#27272a", kind: "color" },
  { name: "--color-sc-bubble-user", label: "bubble-user", group: "Surfaces", def: "#27272a", kind: "color" },
  { name: "--color-sc-border", label: "border", group: "Surfaces", def: "#27272a", kind: "color" },
  { name: "--color-sc-border-strong", label: "border-strong", group: "Surfaces", def: "#3f3f46", kind: "color" },
  { name: "--color-sc-text", label: "text", group: "Text", def: "#fafafa", kind: "color" },
  { name: "--color-sc-muted", label: "muted", group: "Text", def: "#a1a1aa", kind: "color" },
  { name: "--color-sc-dim", label: "dim", group: "Text", def: "#71717a", kind: "color" },
  { name: "--color-sc-code-bg", label: "code-bg", group: "Code", def: "#09090b", kind: "color" },
  { name: "--color-sc-sand", label: "sand", group: "Brand", def: "#D4A574", kind: "color" },
  { name: "--color-sc-glyph-gold", label: "glyph-gold", group: "Brand", def: "#E6B800", kind: "color" },
  { name: "--color-sc-verb-cyan", label: "verb-cyan", group: "Brand", def: "#4DD0E1", kind: "color" },
  { name: "--color-sc-completion", label: "completion", group: "Brand", def: "#7FE3A5", kind: "color" },
  { name: "--color-sc-meta", label: "meta", group: "Brand", def: "#52525b", kind: "color" },
  { name: "--color-sc-error", label: "error", group: "Brand", def: "#F87171", kind: "color" },
  { name: "--font-sans", label: "font-sans", group: "Fonts", def: "'Inter', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif", kind: "font" },
  { name: "--font-mono", label: "font-mono", group: "Fonts", def: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace", kind: "font" },
]

const GROUP_ORDER: Group[] = ["Surfaces", "Text", "Code", "Brand", "Fonts"]
const GROUP_COMMENT: Record<Group, string> = {
  Surfaces: "Surfaces", Text: "Text", Code: "Code blocks", Brand: "Brand (SandCastles palette)", Fonts: "Typography",
}

interface StudioState { open: boolean; overrides: Record<string, string> }

function readLS(): StudioState {
  if (typeof window === "undefined") return { open: false, overrides: {} }
  try {
    const raw = window.localStorage.getItem(LS_KEY)
    if (!raw) return { open: false, overrides: {} }
    const p = JSON.parse(raw) as Partial<StudioState>
    return { open: !!p.open, overrides: p.overrides && typeof p.overrides === "object" ? { ...p.overrides } : {} }
  } catch {
    return { open: false, overrides: {} }
  }
}

function writeLS(s: StudioState): void {
  try { window.localStorage.setItem(LS_KEY, JSON.stringify(s)) } catch { /* quota / private mode: ignore */ }
}

function readVar(name: string): string {
  if (typeof window === "undefined") return ""
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim()
}

function asHex(v: string): string | null {
  return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(v) ? v : null
}

// Fixed (token-independent) panel styling so the tool survives any edit.
const panelStyle: CSSProperties = {
  position: "fixed", top: 0, right: 0, bottom: 0, width: 360, zIndex: 2147483000,
  background: "#0b0b0d", color: "#e6e6e8", borderLeft: "1px solid #2a2a2e",
  boxShadow: "-8px 0 24px rgba(0,0,0,0.5)", display: "flex", flexDirection: "column",
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12,
}
const headerStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderBottom: "1px solid #2a2a2e" }
const bodyStyle: CSSProperties = { flex: 1, overflowY: "auto", padding: "6px 12px" }
const groupHeadStyle: CSSProperties = { margin: "12px 0 4px", fontSize: 10, letterSpacing: 1, textTransform: "uppercase", color: "#6b7280" }
const textInputStyle: CSSProperties = { flex: 1, minWidth: 0, background: "#161619", color: "#e6e6e8", border: "1px solid #34343a", borderRadius: 4, padding: "3px 6px", fontFamily: "inherit", fontSize: 11 }
const labelStyle: CSSProperties = { width: 84, color: "#8b8b92", fontSize: 10, flexShrink: 0 }
const btnStyle: CSSProperties = { background: "#1c1c20", color: "#cfcfd4", border: "1px solid #34343a", borderRadius: 4, padding: "4px 8px", cursor: "pointer", fontFamily: "inherit", fontSize: 11 }
const footerStyle: CSSProperties = { borderTop: "1px solid #2a2a2e", padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8 }

export default function ThemeStudio() {
  const [studio, setStudio] = useState<StudioState>(readLS)
  const [copied, setCopied] = useState(false)

  // Re-apply any persisted overrides to :root once on mount, so a saved working
  // set survives reload even while the panel is closed.
  useEffect(() => {
    const saved = readLS().overrides
    for (const [name, value] of Object.entries(saved)) {
      document.documentElement.style.setProperty(name, value)
    }
  }, [])

  // App-wide toggle (Cmd/Ctrl+Shift+Comma) + Escape to close. e.code is used so
  // it is layout-independent (Shift+Comma yields "<" on a US e.key).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === "Comma") {
        e.preventDefault()
        setStudio((s) => { const next = { ...s, open: !s.open }; writeLS(next); return next })
      } else if (e.key === "Escape") {
        setStudio((s) => {
          if (!s.open) return s
          const next = { ...s, open: false }
          writeLS(next)
          return next
        })
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const close = () => setStudio((s) => { const next = { ...s, open: false }; writeLS(next); return next })

  const setToken = (name: string, value: string) => {
    document.documentElement.style.setProperty(name, value)
    setStudio((s) => { const next = { ...s, overrides: { ...s.overrides, [name]: value } }; writeLS(next); return next })
    setCopied(false)
  }

  const resetToken = (name: string) => {
    document.documentElement.style.removeProperty(name)
    setStudio((s) => { const o = { ...s.overrides }; delete o[name]; const next = { ...s, overrides: o }; writeLS(next); return next })
    setCopied(false)
  }

  const resetAll = () => {
    for (const t of TOKENS) document.documentElement.style.removeProperty(t.name)
    setStudio((s) => { const next = { ...s, overrides: {} }; writeLS(next); return next })
    setCopied(false)
  }

  const valueOf = (t: TokenDef): string => studio.overrides[t.name] ?? (readVar(t.name) || t.def)

  const exportBlock = (() => {
    const lines: string[] = ["@theme {"]
    GROUP_ORDER.forEach((group, gi) => {
      if (gi > 0) lines.push("")
      lines.push(`  /* ${GROUP_COMMENT[group]} */`)
      for (const t of TOKENS.filter((x) => x.group === group)) lines.push(`  ${t.name}: ${valueOf(t)};`)
    })
    lines.push("}")
    return lines.join("\n")
  })()

  const copyExport = () => {
    void navigator.clipboard?.writeText(exportBlock).then(() => setCopied(true)).catch(() => setCopied(false))
  }

  if (!studio.open) return null

  const dirty = Object.keys(studio.overrides).length

  return (
    <div style={panelStyle} role="dialog" aria-label="Theme Studio" data-testid="theme-studio">
      <div style={headerStyle}>
        <span style={{ fontWeight: 700, fontSize: 13, color: "#fff" }}>Theme Studio</span>
        <span style={{ fontSize: 10, color: "#6b7280" }}>{dirty > 0 ? `${dirty} edited` : "dev"}</span>
        <button onClick={close} title="Close (Esc)" aria-label="Close" style={{ ...btnStyle, marginLeft: "auto", padding: "2px 8px" }}>✕</button>
      </div>

      <div style={bodyStyle}>
        {GROUP_ORDER.map((group) => (
          <div key={group}>
            <div style={groupHeadStyle}>{group}</div>
            {TOKENS.filter((t) => t.group === group).map((t) => {
              const v = valueOf(t)
              const overridden = studio.overrides[t.name] !== undefined
              return (
                <div key={t.name} style={{ display: "flex", alignItems: "center", gap: 6, padding: "3px 0" }}>
                  {t.kind === "color" && (
                    <input
                      type="color"
                      value={asHex(v) ?? "#000000"}
                      onChange={(e) => setToken(t.name, e.target.value)}
                      aria-label={`${t.label} color`}
                      style={{ width: 26, height: 22, padding: 0, border: "1px solid #34343a", borderRadius: 4, background: "none", cursor: "pointer", flexShrink: 0 }}
                    />
                  )}
                  <input
                    type="text"
                    spellCheck={false}
                    value={v}
                    data-token={t.name}
                    onChange={(e) => setToken(t.name, e.target.value)}
                    style={t.kind === "font" ? { ...textInputStyle } : textInputStyle}
                  />
                  <span style={labelStyle} title={t.name}>{t.label}</span>
                  <button
                    onClick={() => resetToken(t.name)}
                    title="Reset to default"
                    aria-label={`Reset ${t.label}`}
                    disabled={!overridden}
                    style={{ ...btnStyle, padding: "2px 6px", opacity: overridden ? 1 : 0.3, cursor: overridden ? "pointer" : "default" }}
                  >↺</button>
                </div>
              )
            })}
          </div>
        ))}
      </div>

      <div style={footerStyle}>
        <div style={{ display: "flex", gap: 8 }}>
          <button onClick={resetAll} style={btnStyle} disabled={dirty === 0}>Reset all</button>
          <button onClick={copyExport} style={{ ...btnStyle, marginLeft: "auto" }}>{copied ? "Copied ✓" : "Copy @theme"}</button>
        </div>
        <textarea
          readOnly
          value={exportBlock}
          data-testid="theme-export"
          spellCheck={false}
          onFocus={(e) => e.currentTarget.select()}
          style={{ height: 120, resize: "vertical", background: "#161619", color: "#bfe3c8", border: "1px solid #34343a", borderRadius: 4, padding: 8, fontFamily: "inherit", fontSize: 10, whiteSpace: "pre" }}
        />
        <div style={{ fontSize: 10, color: "#6b7280" }}>Cmd/Ctrl+Shift+Comma toggles · persists to localStorage · paste the block into src/index.css</div>
      </div>
    </div>
  )
}
