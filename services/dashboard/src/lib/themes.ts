// Curated dark themes for the user-facing Appearance settings.
//
// A theme repaints the neutral surface + text tokens (the chrome) by writing the
// Tailwind v4 --color-sc-* custom properties on :root, the same runtime mechanism
// as the accent picker and the dev Theme Studio. The brand / status tokens (sand,
// glyph-gold, verb-cyan, completion, error) are intentionally left at their
// defaults so success / error meaning stays consistent across themes; each
// theme's personality comes from its surfaces plus its accent. Every theme is
// dark, so the fixed semantic status colors (tuned for dark backgrounds) stay
// legible, and each accent is dark enough to carry white button text.

import { applyAccent } from "./accent"

export interface Theme {
  key: string
  label: string
  /** Default accent for this theme. The user can still override it afterward. */
  accent: string
  /** Short surface/text token name -> hex value. */
  tokens: Record<string, string>
}

// The neutral surface + text tokens a theme paints (short name -> --color-sc-<name>).
export const THEME_TOKEN_NAMES = [
  "bg", "bg-raised", "surface", "row", "hover", "elevated", "bubble-user",
  "border", "border-strong", "code-bg",
  "text", "text-bright", "text-secondary", "muted", "dim", "meta", "text-strong",
] as const

export const THEMES: Theme[] = [
  {
    key: "midnight",
    label: "Midnight",
    accent: "#2563EB",
    tokens: {
      bg: "#0a0a0a", "bg-raised": "#0f0f0f", surface: "#18181b", row: "#1a1a1f",
      hover: "#1f1f23", elevated: "#27272a", "bubble-user": "#27272a",
      border: "#27272a", "border-strong": "#3f3f46", "code-bg": "#09090b",
      text: "#fafafa", "text-bright": "#e4e4e7", "text-secondary": "#d4d4d8",
      muted: "#a1a1aa", dim: "#71717a", meta: "#52525b", "text-strong": "#f4f4f5",
    },
  },
  {
    key: "carbon",
    label: "Carbon",
    accent: "#4b5563",
    tokens: {
      bg: "#0c0c0c", "bg-raised": "#121212", surface: "#1a1a1a", row: "#1c1c1c",
      hover: "#232323", elevated: "#2b2b2b", "bubble-user": "#2b2b2b",
      border: "#2a2a2a", "border-strong": "#3d3d3d", "code-bg": "#080808",
      text: "#f5f5f5", "text-bright": "#e5e5e5", "text-secondary": "#d4d4d4",
      muted: "#a3a3a3", dim: "#737373", meta: "#525252", "text-strong": "#fafafa",
    },
  },
  {
    key: "nord",
    label: "Nord",
    accent: "#5e81ac",
    tokens: {
      bg: "#242933", "bg-raised": "#2a2f3a", surface: "#2e3440", row: "#333a48",
      hover: "#3b4252", elevated: "#434c5e", "bubble-user": "#434c5e",
      border: "#3b4252", "border-strong": "#4c566a", "code-bg": "#20242d",
      text: "#eceff4", "text-bright": "#e5e9f0", "text-secondary": "#d8dee9",
      muted: "#aeb6c5", dim: "#7b8394", meta: "#5c6679", "text-strong": "#eceff4",
    },
  },
  {
    key: "dracula",
    label: "Dracula",
    accent: "#7c5cdf",
    tokens: {
      bg: "#21222c", "bg-raised": "#282a36", surface: "#2d2f3d", row: "#343746",
      hover: "#3a3d4d", elevated: "#44475a", "bubble-user": "#44475a",
      border: "#3a3d4d", "border-strong": "#565973", "code-bg": "#1d1e26",
      text: "#f8f8f2", "text-bright": "#f0f0eb", "text-secondary": "#dcdce0",
      muted: "#abacc4", dim: "#7d7f99", meta: "#6272a4", "text-strong": "#f8f8f2",
    },
  },
  {
    key: "solarized",
    label: "Solarized Dark",
    accent: "#2076bd",
    tokens: {
      bg: "#002b36", "bg-raised": "#053b47", surface: "#073642", row: "#0a3f4c",
      hover: "#0e4956", elevated: "#0f4d5c", "bubble-user": "#0f4d5c",
      border: "#0e4956", "border-strong": "#1a5b6b", "code-bg": "#00242e",
      text: "#fdf6e3", "text-bright": "#eee8d5", "text-secondary": "#d3cfc0",
      muted: "#93a1a1", dim: "#6f8389", meta: "#586e75", "text-strong": "#fdf6e3",
    },
  },
  {
    key: "gruvbox",
    label: "Gruvbox",
    accent: "#c2570f",
    tokens: {
      bg: "#1d2021", "bg-raised": "#232829", surface: "#282828", row: "#32302f",
      hover: "#3c3836", elevated: "#504945", "bubble-user": "#504945",
      border: "#3c3836", "border-strong": "#665c54", "code-bg": "#161819",
      text: "#fbf1c7", "text-bright": "#ebdbb2", "text-secondary": "#d5c4a1",
      muted: "#a89984", dim: "#928374", meta: "#7c6f64", "text-strong": "#fbf1c7",
    },
  },
  {
    key: "tokyonight",
    label: "Tokyo Night",
    accent: "#4668c4",
    tokens: {
      bg: "#1a1b26", "bg-raised": "#1e2030", surface: "#24283b", row: "#282d40",
      hover: "#2e3450", elevated: "#353b54", "bubble-user": "#353b54",
      border: "#2a2f45", "border-strong": "#414868", "code-bg": "#16161e",
      text: "#c8d1f5", "text-bright": "#b8c2ee", "text-secondary": "#a9b1d6",
      muted: "#7f87b0", dim: "#565f89", meta: "#474e72", "text-strong": "#c8d1f5",
    },
  },
  {
    key: "mocha",
    label: "Catppuccin Mocha",
    accent: "#7d5bd0",
    tokens: {
      bg: "#181825", "bg-raised": "#1e1e2e", surface: "#28283d", row: "#2e2e44",
      hover: "#34344c", elevated: "#313244", "bubble-user": "#313244",
      border: "#2c2c40", "border-strong": "#45475a", "code-bg": "#11111b",
      text: "#cdd6f4", "text-bright": "#bac2de", "text-secondary": "#a6adc8",
      muted: "#9399b2", dim: "#6c7086", meta: "#585b70", "text-strong": "#cdd6f4",
    },
  },
  {
    key: "rosepine",
    label: "Rosé Pine",
    accent: "#31748f",
    tokens: {
      bg: "#191724", "bg-raised": "#1c1a29", surface: "#1f1d2e", row: "#232139",
      hover: "#26233a", elevated: "#2a2740", "bubble-user": "#2a2740",
      border: "#26233a", "border-strong": "#403d52", "code-bg": "#15131f",
      text: "#e0def4", "text-bright": "#d0cce8", "text-secondary": "#c4c0d8",
      muted: "#908caa", dim: "#6e6a86", meta: "#56526e", "text-strong": "#e0def4",
    },
  },
  {
    // Accessibility: pure black/white with deliberately bright borders (so
    // element boundaries are clearly visible) and bright "muted/dim" text (so
    // secondary text stays legible). The accent stays a strong blue dark enough
    // to carry white button text at AA.
    key: "highcontrast",
    label: "High Contrast",
    accent: "#1565ff",
    tokens: {
      bg: "#000000", "bg-raised": "#0a0a0a", surface: "#141414", row: "#181818",
      hover: "#242424", elevated: "#1e1e1e", "bubble-user": "#1e1e1e",
      border: "#6e6e6e", "border-strong": "#9a9a9a", "code-bg": "#000000",
      text: "#ffffff", "text-bright": "#fafafa", "text-secondary": "#f0f0f0",
      muted: "#d6d6d6", dim: "#b8b8b8", meta: "#9e9e9e", "text-strong": "#ffffff",
    },
  },
  {
    // The one LIGHT theme. Its light `bg` flips data-sc-mode to "light"
    // (applyThemeObject), which triggers the light-mode CSS fixups in
    // index.css (remapping literal white text, softening shadows).
    key: "daylight",
    label: "Daylight",
    accent: "#2563EB",
    tokens: {
      bg: "#f6f6f7", "bg-raised": "#ffffff", surface: "#ffffff", row: "#f1f1f3",
      hover: "#ebebee", elevated: "#e8e8ec", "bubble-user": "#e5edff",
      border: "#e2e2e6", "border-strong": "#c9c9d0", "code-bg": "#f3f3f5",
      text: "#1c1c20", "text-bright": "#0b0b0d", "text-secondary": "#33333a",
      muted: "#5c5c66", dim: "#7a7a85", meta: "#a0a0aa", "text-strong": "#111114",
    },
  },
]

export const DEFAULT_THEME_KEY = "midnight"

// Key used for an AI-generated theme; its tokens live in settings (customTheme),
// not in THEMES.
export const CUSTOM_THEME_KEY = "custom"

/** Shape of an AI-generated / stored custom theme (no preset key). */
export interface CustomTheme {
  label: string
  accent: string
  tokens: Record<string, string>
}

const HEX = /^#[0-9a-fA-F]{6}$/

/** Runtime guard for a customTheme loaded from localStorage (untyped JSON). */
export function isValidCustomTheme(value: unknown): value is CustomTheme {
  if (!value || typeof value !== "object") return false
  const v = value as Record<string, unknown>
  if (typeof v.label !== "string" || typeof v.accent !== "string" || !HEX.test(v.accent)) return false
  if (!v.tokens || typeof v.tokens !== "object") return false
  const tokens = v.tokens as Record<string, unknown>
  return THEME_TOKEN_NAMES.every((name) => typeof tokens[name] === "string" && HEX.test(tokens[name] as string))
}

const BY_KEY = new Map(THEMES.map((t) => [t.key, t]))

export function getTheme(key: string): Theme {
  return BY_KEY.get(key) ?? BY_KEY.get(DEFAULT_THEME_KEY)!
}

/** Relative luminance of a #rrggbb color (0 = black, 1 = white). */
function luminance(hex: string): number {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim())
  if (!m) return 0
  const n = parseInt(m[1], 16)
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

// ---- Tinted mode -----------------------------------------------------------
// A third appearance mode (alongside Dark/Light): a dark theme whose SURFACES
// are washed toward the current accent, so the whole UI takes on that color.
// It's computed from the accent (not a fixed palette), so it updates whenever
// the accent changes.
export const TINTED_THEME_KEY = "tinted"

function hexToRgb(hex: string): [number, number, number] {
  const m = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim())
  if (!m) return [10, 10, 13]
  const n = parseInt(m[1], 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}
function mixHex(a: string, b: string, t: number): string {
  const [ar, ag, ab] = hexToRgb(a), [br, bg, bb] = hexToRgb(b)
  const ch = (x: number, y: number) => Math.round(x + (y - x) * t).toString(16).padStart(2, "0")
  return `#${ch(ar, br)}${ch(ag, bg)}${ch(ab, bb)}`
}

/** Build a dark, accent-washed token set. Surfaces blend toward `accent`; text
 *  stays light for readability. */
export function makeTintedTokens(accent: string): Record<string, string> {
  const A = HEX.test(accent) ? accent : "#2563EB"
  return {
    bg: mixHex("#0a0a0d", A, 0.10),
    "bg-raised": mixHex("#101016", A, 0.12),
    surface: mixHex("#17171f", A, 0.14),
    row: mixHex("#1d1d25", A, 0.14),
    hover: mixHex("#26262f", A, 0.16),
    elevated: mixHex("#20202a", A, 0.16),
    "bubble-user": mixHex("#22222d", A, 0.22),
    border: mixHex("#2c2c37", A, 0.20),
    "border-strong": mixHex("#3f3f4a", A, 0.22),
    "code-bg": mixHex("#0e0e14", A, 0.10),
    text: "#f4f3f7",
    "text-bright": "#ffffff",
    "text-secondary": "#dad8e0",
    muted: mixHex("#a1a1aa", A, 0.14),
    dim: mixHex("#71717a", A, 0.14),
    meta: mixHex("#52525b", A, 0.16),
    "text-strong": "#fbfbfd",
  }
}

/** Read the currently-applied accent from :root, for recomputing tinted tokens
 *  when only the key is known. Falls back to the default blue. */
function currentAccent(): string {
  if (typeof document === "undefined") return "#2563EB"
  const v = getComputedStyle(document.documentElement).getPropertyValue("--color-sc-accent").trim()
  return HEX.test(v) ? v : "#2563EB"
}

/** Paint an explicit set of surface/text token values on :root (no accent).
 *  Also stamps data-sc-mode ("light"/"dark") from the background luminance so
 *  the light-mode CSS fixups (index.css) apply to ANY light theme - preset or
 *  AI-generated - without a separate flag. */
export function applyThemeObject(tokens: Record<string, string>): void {
  if (typeof document === "undefined") return
  const root = document.documentElement
  for (const name of THEME_TOKEN_NAMES) {
    const value = tokens[name]
    if (value) root.style.setProperty(`--color-sc-${name}`, value)
  }
  if (tokens.bg) root.setAttribute("data-sc-mode", luminance(tokens.bg) > 0.5 ? "light" : "dark")
}

/**
 * Paint a preset theme's surface + text tokens on :root. Does NOT touch the
 * accent, so a user's chosen accent can be layered on top (see initTheme /
 * Settings).
 */
export function applyThemeTokens(key: string): void {
  if (key === TINTED_THEME_KEY) {
    applyThemeObject(makeTintedTokens(currentAccent()))
    return
  }
  applyThemeObject(getTheme(key).tokens)
}

/** Apply a theme AND adopt its default accent (the user can override after). */
export function applyTheme(key: string): void {
  const theme = getTheme(key)
  applyThemeTokens(theme.key)
  applyAccent(theme.accent)
}
