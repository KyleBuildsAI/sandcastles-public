// Curated font choices for the user-facing Appearance settings.
//
// Every value is a font-family STACK built from fonts already present on common
// macOS / Windows / Linux systems, so picking one triggers no network request,
// needs no CSP change, and ships no font binaries. Selecting an option writes
// the Tailwind v4 @theme tokens --font-sans / --font-mono on :root (the same
// runtime mechanism the developer Theme Studio uses), which restyles the whole
// UI with no per-component changes. Loading custom web fonts (e.g. Google Fonts)
// is a separate, later option that would require a Caddyfile CSP change.

export interface FontOption { key: string; label: string; stack: string }

export const UI_FONTS: FontOption[] = [
  { key: "geometric", label: "Geometric Sans (default)", stack: "Arial, 'Helvetica Neue', Helvetica, sans-serif" },
  { key: "inter",     label: "Inter",           stack: "'Inter', ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif" },
  { key: "system",    label: "System default",  stack: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif" },
  { key: "humanist",  label: "Humanist Sans",   stack: "Calibri, 'Gill Sans', 'Gill Sans MT', 'Trebuchet MS', sans-serif" },
  { key: "rounded",   label: "Rounded",         stack: "'Segoe UI', Roboto, 'Helvetica Neue', Arial, 'Noto Sans', sans-serif" },
  { key: "modern",    label: "Modern Sans",     stack: "'Trebuchet MS', 'Lucida Grande', 'Lucida Sans Unicode', 'Lucida Sans', sans-serif" },
  { key: "classic",   label: "Classic Serif",   stack: "Georgia, Garamond, 'Times New Roman', serif" },
  { key: "elegant",   label: "Elegant Serif",   stack: "'Palatino Linotype', Palatino, 'Book Antiqua', Georgia, serif" },
  // OpenDyslexic is self-hosted (@font-face in index.css, public/fonts/*.woff2),
  // so it works offline and within the strict font-src 'self' CSP. Comic Sans MS
  // is a deliberate fallback: it shares the dyslexia-friendly, irregular shapes.
  { key: "dyslexic",  label: "OpenDyslexic (dyslexia-friendly)", stack: "'OpenDyslexic', 'Comic Sans MS', 'Comic Neue', sans-serif" },
]

export const MONO_FONTS: FontOption[] = [
  { key: "menlo",    label: "System Mono (default)", stack: "ui-monospace, 'SFMono-Regular', Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace" },
  { key: "coding",   label: "Coding",               stack: "Monaco, Menlo, 'Ubuntu Mono', Consolas, monospace" },
  { key: "terminal", label: "Terminal",             stack: "'Courier New', Courier, monospace" },
]

export const DEFAULT_UI_FONT_KEY = "geometric"
export const DEFAULT_MONO_FONT_KEY = "menlo"

const UI_BY_KEY = new Map(UI_FONTS.map((f) => [f.key, f.stack]))
const MONO_BY_KEY = new Map(MONO_FONTS.map((f) => [f.key, f.stack]))
const DEFAULT_UI_STACK = UI_FONTS.find((f) => f.key === DEFAULT_UI_FONT_KEY)?.stack ?? "sans-serif"
const DEFAULT_MONO_STACK = MONO_FONTS.find((f) => f.key === DEFAULT_MONO_FONT_KEY)?.stack ?? "monospace"

/**
 * Apply font choices live by writing the @theme tokens on :root. Unknown keys
 * fall back to the defaults. Mirrors the Theme Studio's setProperty engine.
 */
export function applyFonts(opts: { uiFontKey?: string; monoFontKey?: string }): void {
  if (typeof document === "undefined") return
  const root = document.documentElement
  if (opts.uiFontKey) {
    root.style.setProperty("--font-sans", UI_BY_KEY.get(opts.uiFontKey) ?? DEFAULT_UI_STACK)
  }
  if (opts.monoFontKey) {
    root.style.setProperty("--font-mono", MONO_BY_KEY.get(opts.monoFontKey) ?? DEFAULT_MONO_STACK)
  }
}
