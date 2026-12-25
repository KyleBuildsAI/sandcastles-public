/**
 * Hand-rolled settings store. Matches the codebase's existing convention
 * (raw localStorage in lib/auth.tsx, lib/ws.ts, useWebSocket.ts) - no
 * zustand or other state-management dep is introduced.
 *
 * The shape is intentionally narrow: a single JSON blob under one
 * localStorage key. Cross-tab sync via the `storage` event so flipping
 * a toggle on the dashboard updates a chat shell open in a sister tab.
 */
import { useEffect, useSyncExternalStore } from "react"
import type { CustomTheme } from "../lib/themes"
import type { BackgroundConfig, SavedBackground } from "../lib/backgrounds/types"
import { DEFAULT_BACKGROUND } from "../lib/backgrounds/types"
import type { LiquidGlassConfig } from "../lib/liquidGlass"
import { DEFAULT_LIQUID_GLASS, coerceLiquidGlass } from "../lib/liquidGlass"

const STORAGE_KEY = "sc_settings"

/**
 * A saved AI-generated theme: the existing CustomTheme (label + accent + 17
 * surface/text tokens) plus library metadata. The Appearance UI appends one of
 * these on every successful generate, so regenerating no longer clobbers the
 * prior theme. `hidden` mirrors the assistants enabled-flag spirit (soft hide,
 * entry stays in the array); `model` records the generating model/tier for a
 * provenance badge; `id` is a stable key; `createdAt` is epoch ms.
 */
export interface SavedTheme extends CustomTheme {
  id: string
  model: string
  hidden: boolean
  createdAt: number
}

export interface SettingsState {
  /** When true, the AppShell renders the mobile bottom-nav UX even if
   *  the viewport is wide enough for the desktop sidebar. */
  forceMobileLayout: boolean
  /** When true, the AppShell renders the desktop sidebar UX even on
   *  narrow viewports - useful when you're on a phone and want the
   *  full UI. forceMobileLayout still wins if both are true (mobile
   *  is the narrower, more conservative layout). */
  forceDesktopLayout: boolean
  /** Key into UI_FONTS (lib/fonts.ts): the interface font. */
  uiFontKey: string
  /** Key into MONO_FONTS (lib/fonts.ts): the code / terminal font. */
  monoFontKey: string
  /** Interactive accent color (hex), written to --color-sc-accent. */
  accentColor: string
  /** Key into THEMES (lib/themes.ts), or "custom" for an AI-generated theme. */
  themeKey: string
  /** AI-generated theme (label + accent + 17 surface/text tokens), or null.
   *  This holds the *active* custom theme and is the slot themeInit reads
   *  pre-paint; the library below is the full saved set. */
  customTheme: CustomTheme | null
  /** Saved AI-theme library. Append-only via the Appearance UI; selecting one
   *  copies it into customTheme + themeKey "custom". Never auto-pruned. */
  savedThemes: SavedTheme[]
  /** Active animated background (engine key + tuned params + intensity/speed),
   *  or engine "none" for off. Rendered by SceneBackground, behind all content. */
  background: BackgroundConfig
  /** Saved background library (presets the user kept + AI-generated ones),
   *  append-only via the Appearance UI; mirrors savedThemes. */
  savedBackgrounds: SavedBackground[]
  /** Liquid-glass chrome/panel treatment (frosted, refractive surfaces that
   *  show the animated background through the sidebars/menus). Applied via
   *  lib/liquidGlass.ts; composes with `background`. */
  liquidGlass: LiquidGlassConfig
}

const DEFAULTS: SettingsState = {
  forceMobileLayout: false,
  forceDesktopLayout: false,
  uiFontKey: "geometric",
  monoFontKey: "menlo",
  accentColor: "#2563EB",
  themeKey: "midnight",
  customTheme: null,
  savedThemes: [],
  background: DEFAULT_BACKGROUND,
  savedBackgrounds: [],
  liquidGlass: DEFAULT_LIQUID_GLASS,
}

function readSettings(): SettingsState {
  if (typeof window === "undefined") return DEFAULTS
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return DEFAULTS
    const parsed = JSON.parse(raw) as Partial<SettingsState>
    const merged = { ...DEFAULTS, ...parsed }
    // A corrupt blob could carry a non-array savedThemes; never let the library
    // consumers (.filter/.map) crash on it.
    if (!Array.isArray(merged.savedThemes)) merged.savedThemes = []
    if (!Array.isArray(merged.savedBackgrounds)) merged.savedBackgrounds = []
    // Merge over the default so blobs written before a field existed (e.g.
    // `fullscreen`) still yield a fully-populated config.
    merged.background = merged.background && typeof merged.background === "object"
      ? { ...DEFAULT_BACKGROUND, ...merged.background }
      : DEFAULT_BACKGROUND
    merged.liquidGlass = coerceLiquidGlass(merged.liquidGlass)
    return merged
  } catch {
    return DEFAULTS
  }
}

function writeSettings(next: SettingsState): void {
  if (typeof window === "undefined") return
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch {
    // localStorage may be disabled (private mode); fail silently.
  }
}

// useSyncExternalStore lets the hook subscribe to localStorage changes
// (in-tab via the custom event we dispatch on every write, and
// cross-tab via the native `storage` event).
const SETTINGS_EVENT = "sc-settings-changed"
const subscribers = new Set<() => void>()

function subscribe(callback: () => void): () => void {
  subscribers.add(callback)
  const onStorage = (e: StorageEvent) => {
    if (e.key === STORAGE_KEY) callback()
  }
  const onCustom = () => callback()
  window.addEventListener("storage", onStorage)
  window.addEventListener(SETTINGS_EVENT, onCustom)
  return () => {
    subscribers.delete(callback)
    window.removeEventListener("storage", onStorage)
    window.removeEventListener(SETTINGS_EVENT, onCustom)
  }
}

let cached: SettingsState | null = null
function getSnapshot(): SettingsState {
  if (cached === null) cached = readSettings()
  return cached
}

function getServerSnapshot(): SettingsState {
  return DEFAULTS
}

/**
 * useSettings - read the current settings. Re-renders on any change to
 * the underlying store, in this tab or another.
 */
export function useSettings(): SettingsState {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
}

/**
 * setSetting - mutate one field. Persists, broadcasts to subscribers
 * in this tab via a custom event, and to other tabs via the
 * native `storage` event.
 */
export function setSetting<K extends keyof SettingsState>(key: K, value: SettingsState[K]): void {
  const next: SettingsState = { ...readSettings(), [key]: value }
  cached = next
  writeSettings(next)
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(SETTINGS_EVENT))
  }
}

/**
 * Convenience hook returning [value, setter] for a single field -
 * matches the useState shape so call sites stay readable.
 */
export function useSettingField<K extends keyof SettingsState>(key: K): [SettingsState[K], (next: SettingsState[K]) => void] {
  const settings = useSettings()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { /* no-op; included so linters don't drop the import */ }, [])
  const setter = (next: SettingsState[K]) => setSetting(key, next)
  return [settings[key], setter]
}
