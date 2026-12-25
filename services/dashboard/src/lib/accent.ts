// Accent color for the user-facing Appearance settings.
//
// Writes the interactive accent token --color-sc-accent on :root, plus a derived
// ramp: --color-sc-accent-strong (a darker shade for pressed / darken-hover fills,
// e.g. the Stage 1 primary buttons) and --color-sc-accent-hover (a lighter shade
// for lighten-hover and focus states). Deriving the ramp from the picked color
// means a custom accent restyles hover and focus too, instead of flashing the
// default blue. Tailwind v4 derives every bg-/text-/border-sc-accent* variant
// from these tokens, so writing them restyles the whole app at once. The chat
// brand accent (--color-sc-sand) stays a separate token; surfaces that still
// hardcode a color are unaffected until they are migrated to the sc-* tokens.

export const DEFAULT_ACCENT = "#2563EB" // matches --color-sc-accent in index.css

// The exact Tailwind blue-700 / blue-500 the ramp tokens default to. Used so the
// default accent reproduces the original look byte-for-byte; the channel mixing
// below is only an approximation, which is fine for arbitrary custom accents.
const DEFAULT_ACCENT_STRONG = "#1D4ED8" // blue-700
const DEFAULT_ACCENT_HOVER = "#3B82F6" // blue-500

export interface AccentPreset { label: string; value: string }

// 600-level, saturated values so white button text stays readable.
export const ACCENT_PRESETS: AccentPreset[] = [
  { label: "Blue (default)", value: "#2563EB" },
  { label: "Violet",         value: "#7C3AED" },
  { label: "Cyan",           value: "#06B6D4" },
  { label: "Emerald",        value: "#059669" },
  { label: "Amber",          value: "#D97706" },
  { label: "Rose",           value: "#E11D48" },
  { label: "Hot Pink",       value: "#EC4899" },
  { label: "Sand",           value: "#B4824A" },
  // Bright chartreuse. Very light, so white button text on it has low
  // contrast - the derived ramp still tracks it; noted per the user's pick.
  { label: "Volt",           value: "#c0ff04" },
]

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)))
}

function parseHex(hex: string): [number, number, number] | null {
  const match = /^#?([0-9a-fA-F]{6})$/.exec(hex.trim())
  if (!match) return null
  const int = parseInt(match[1], 16)
  return [(int >> 16) & 255, (int >> 8) & 255, int & 255]
}

function toHex(red: number, green: number, blue: number): string {
  return "#" + [red, green, blue].map((channel) => clampChannel(channel).toString(16).padStart(2, "0")).join("")
}

/** Mix a color toward a single grey target (0 = black, 255 = white) by a 0..1 fraction. */
function mixToward(rgb: [number, number, number], target: number, amount: number): string {
  const [red, green, blue] = rgb
  return toHex(red + (target - red) * amount, green + (target - green) * amount, blue + (target - blue) * amount)
}

/** WCAG relative luminance (0 = black .. 1 = white), for picking readable ink. */
function relativeLuminance(rgb: [number, number, number]): number {
  const [r, g, b] = rgb.map((channel) => {
    const s = channel / 255
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

// Ink for text on accent fills: near-black on light accents (Volt), white on
// dark ones. Surfaces opt in with text-sc-on-accent.
const ON_ACCENT_DARK = "rgba(0, 0, 0, 0.88)"
const ON_ACCENT_LIGHT = "#ffffff"

/**
 * Apply the accent live by writing the accent token and its derived hover/strong
 * ramp on :root. The default blue reproduces the exact original ramp; any other
 * color derives a darker pressed shade and a lighter hover/focus shade so the
 * whole interactive accent tracks the user's choice.
 */
export function applyAccent(color: string): void {
  if (typeof document === "undefined") return
  const root = document.documentElement
  const value = color || DEFAULT_ACCENT
  root.style.setProperty("--color-sc-accent", value)

  const isDefault = value.trim().toLowerCase() === DEFAULT_ACCENT.toLowerCase()
  const rgb = parseHex(value)
  if (isDefault || !rgb) {
    // Reproduce the original blue ramp exactly for the default, and fall back to
    // it for an unparseable color rather than guessing.
    root.style.setProperty("--color-sc-accent-strong", DEFAULT_ACCENT_STRONG)
    root.style.setProperty("--color-sc-accent-hover", DEFAULT_ACCENT_HOVER)
    root.style.setProperty("--color-sc-on-accent", ON_ACCENT_LIGHT)
    return
  }
  root.style.setProperty("--color-sc-accent-strong", mixToward(rgb, 0, 0.16))
  root.style.setProperty("--color-sc-accent-hover", mixToward(rgb, 255, 0.2))
  root.style.setProperty("--color-sc-on-accent", relativeLuminance(rgb) > 0.5 ? ON_ACCENT_DARK : ON_ACCENT_LIGHT)
}
