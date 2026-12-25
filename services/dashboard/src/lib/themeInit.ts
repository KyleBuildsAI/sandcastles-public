import { applyFonts, DEFAULT_UI_FONT_KEY, DEFAULT_MONO_FONT_KEY } from "./fonts"
import { applyAccent, DEFAULT_ACCENT } from "./accent"
import { applyThemeTokens, applyThemeObject, isValidCustomTheme, makeTintedTokens, CUSTOM_THEME_KEY, TINTED_THEME_KEY, DEFAULT_THEME_KEY } from "./themes"
import { applyLiquidGlass, coerceLiquidGlass } from "./liquidGlass"

// Apply the saved Appearance preferences (theme + fonts + accent) to :root BEFORE
// React mounts, so the choice paints on the first frame with no flash of the
// default. Reads the same localStorage blob the settings store uses
// ("sc_settings", see hooks/useSettings.ts); falls back to defaults on a missing
// or malformed value. The theme paints the surface/text tokens first, then the
// accent is applied on top, so a user's chosen accent always wins over the
// theme's default accent.
export function initTheme(): void {
  let saved: { uiFontKey?: unknown; monoFontKey?: unknown; accentColor?: unknown; themeKey?: unknown; customTheme?: unknown; liquidGlass?: unknown } = {}
  try {
    const raw = localStorage.getItem("sc_settings")
    if (raw) saved = JSON.parse(raw) as typeof saved
  } catch {
    // localStorage unavailable (private mode) or malformed JSON: use defaults.
  }
  if (saved.themeKey === CUSTOM_THEME_KEY && isValidCustomTheme(saved.customTheme)) {
    applyThemeObject(saved.customTheme.tokens)
  } else if (saved.themeKey === TINTED_THEME_KEY) {
    // Tinted is derived from the accent - compute from the stored accent so it
    // paints correctly before applyAccent() runs below.
    applyThemeObject(makeTintedTokens(typeof saved.accentColor === "string" ? saved.accentColor : DEFAULT_ACCENT))
  } else {
    applyThemeTokens(typeof saved.themeKey === "string" ? saved.themeKey : DEFAULT_THEME_KEY)
  }
  applyFonts({
    uiFontKey: typeof saved.uiFontKey === "string" ? saved.uiFontKey : DEFAULT_UI_FONT_KEY,
    monoFontKey: typeof saved.monoFontKey === "string" ? saved.monoFontKey : DEFAULT_MONO_FONT_KEY,
  })
  applyAccent(typeof saved.accentColor === "string" ? saved.accentColor : DEFAULT_ACCENT)
  applyLiquidGlass(coerceLiquidGlass(saved.liquidGlass))
}
