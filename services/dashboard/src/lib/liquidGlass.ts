// Liquid-glass surface treatment for the dashboard chrome + panels.
//
// Inspired by rdev/liquid-glass-react, reimplemented self-contained (no npm
// dep, CSP-safe): a frosted, lightly-refractive translucent surface that lets
// the animated background show through the sidebars / header / bottom nav
// (".sc-chrome") and - optionally - the main content area (".sc-glass-panel").
//
// The look is pure CSS: backdrop-filter blur + saturate + an inline SVG
// feDisplacementMap for the "liquid" edge refraction, a translucent tint, and
// a specular inset highlight. Strength for the chrome and the panels is
// controlled INDEPENDENTLY (0..1), written as CSS custom properties the rules
// in index.css scale blur + tint from. Enabling sets `data-sc-glass="on"` on
// <html>; the SVG filter lives in <LiquidGlass/>. Composes with any animated
// background (SceneBackground) - the glass refracts whatever is behind it.

export interface LiquidGlassConfig {
  /** Master on/off. */
  enabled: boolean
  /** Sidebar / header / bottom-nav / menu glass strength, 0..1
   *  (0 = barely frosted, 1 = heavily frosted). */
  chrome: number
  /** Main content panels glass strength, 0..1. 0 = content sits over the
   *  raw animation (the default - "everything else stays animated"). */
  panels: number
}

export const DEFAULT_LIQUID_GLASS: LiquidGlassConfig = {
  enabled: false,
  // Sidebars/menus (chrome) off by default; panels/content get a subtle 0.05.
  chrome: 0,
  panels: 0.05,
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0))
}

/** Normalize an unknown blob (localStorage) into a valid config. */
export function coerceLiquidGlass(raw: unknown): LiquidGlassConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_LIQUID_GLASS }
  const r = raw as Partial<LiquidGlassConfig>
  return {
    enabled: r.enabled === true,
    chrome: typeof r.chrome === "number" ? clamp01(r.chrome) : DEFAULT_LIQUID_GLASS.chrome,
    panels: typeof r.panels === "number" ? clamp01(r.panels) : DEFAULT_LIQUID_GLASS.panels,
  }
}

/** Write the glass state to :root. Called pre-paint (themeInit) and on every
 *  settings change (LiquidGlass component). */
export function applyLiquidGlass(cfg: LiquidGlassConfig): void {
  if (typeof document === "undefined") return
  const root = document.documentElement
  if (cfg.enabled) {
    root.setAttribute("data-sc-glass", "on")
    root.style.setProperty("--sc-glass-chrome", String(clamp01(cfg.chrome)))
    root.style.setProperty("--sc-glass-panels", String(clamp01(cfg.panels)))
  } else {
    root.removeAttribute("data-sc-glass")
  }
}
