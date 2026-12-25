/**
 * Sandy color theme (Piece 3). Two themes for now - gold + blue -
 * applied as a CSS-variable swap on the overlay's root element rather
 * than as duplicated component variants. Persisted in localStorage so
 * the same theme survives page reloads.
 */
import { useCallback, useEffect, useState } from "react"

export type SandyTheme = "gold" | "blue" | "app"

export interface SandyThemeTokens {
  // Visible names; the values are the inline CSS variables every Sandy
  // visual reads. Keep this surface narrow - when we add more themes
  // we don't want every component carrying a different palette ref.
  /** Outer glow ring + ambient wave stroke. */
  glow: string
  /** Inner core fill at the heart of the circle. */
  core: string
  /** Mid ring fill (between core and glow). */
  ring: string
  /** Accent for the active state indicator (e.g. selected theme dot). */
  accent: string
}

const PALETTES: Record<SandyTheme, SandyThemeTokens> = {
  // Warm-amber gold - readable on the dashboard's near-black bg.
  gold: {
    glow:   "#f5b400",
    core:   "#fde68a",
    ring:   "#a16207",
    accent: "#fde68a",
  },
  // Cool-cyan blue - same brightness band as gold so neither theme
  // looks dimmer next to the other.
  blue: {
    glow:   "#3b82f6",
    core:   "#bfdbfe",
    ring:   "#1d4ed8",
    accent: "#bfdbfe",
  },
  // "Match app" - track the dashboard's custom appearance (the accent set in
  // Settings). Uses live CSS vars + color-mix so Sandy follows the app theme.
  app: {
    glow:   "var(--color-sc-accent)",
    core:   "color-mix(in srgb, var(--color-sc-accent) 55%, white)",
    ring:   "color-mix(in srgb, var(--color-sc-accent) 72%, black)",
    accent: "var(--color-sc-accent)",
  },
}

const STORAGE_KEY = "sandy-theme"

function readStoredTheme(): SandyTheme {
  if (typeof window === "undefined") return "gold"
  const v = window.localStorage.getItem(STORAGE_KEY)
  return v === "blue" || v === "gold" || v === "app" ? v : "gold"
}

export function useSandyTheme() {
  const [theme, setTheme] = useState<SandyTheme>(readStoredTheme)

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, theme)
    } catch {
      // localStorage may be disabled (private mode); ignore - the
      // current-session value still works.
    }
  }, [theme])

  const toggle = useCallback(() => {
    setTheme((p) => (p === "gold" ? "blue" : p === "blue" ? "app" : "gold"))
  }, [])

  return { theme, setTheme, toggle, tokens: PALETTES[theme] }
}
