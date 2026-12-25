// Pure validation for AI-generated dashboard themes. Kept dependency-free so it
// can be unit-tested without the route's app graph (LLM, db, express).
//
// The endpoint (routes/appearance.ts) trusts an LLM for the colors, so these
// gates are the only guarantee that a generated theme is a usable DARK theme
// with legible text and an accent that carries white button text.

// The neutral surface + text tokens a theme paints. Mirrors the frontend
// THEME_TOKEN_NAMES in services/dashboard/src/lib/themes.ts; both must stay in
// sync.
export const TOKEN_NAMES = [
  "bg", "bg-raised", "surface", "row", "hover", "elevated", "bubble-user",
  "border", "border-strong", "code-bg",
  "text", "text-bright", "text-secondary", "muted", "dim", "meta", "text-strong",
] as const;

const HEX = /^#[0-9a-fA-F]{6}$/;

export function luminance(hex: string): number {
  const h = hex.replace("#", "");
  const c = [0, 2, 4]
    .map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

export function contrast(a: string, b: string): number {
  const l1 = luminance(a), l2 = luminance(b);
  const hi = Math.max(l1, l2), lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

export interface GeneratedTheme {
  label: string;
  accent: string;
  tokens: Record<string, string>;
}

export type ThemeValidation = { ok: true; theme: GeneratedTheme } | { ok: false; reason: string };

export function validateTheme(parsed: unknown): ThemeValidation {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "response was not a JSON object" };
  }
  const obj = parsed as Record<string, unknown>;
  const label = typeof obj.label === "string" && obj.label.trim() ? obj.label.trim().slice(0, 40) : "AI Theme";
  const accent = typeof obj.accent === "string" ? obj.accent.trim() : "";
  if (!HEX.test(accent)) return { ok: false, reason: "accent must be a #rrggbb hex" };

  const rawTokens = obj.tokens;
  if (!rawTokens || typeof rawTokens !== "object" || Array.isArray(rawTokens)) {
    return { ok: false, reason: "tokens object is missing" };
  }
  const tokens: Record<string, string> = {};
  for (const name of TOKEN_NAMES) {
    const value = (rawTokens as Record<string, unknown>)[name];
    if (typeof value !== "string" || !HEX.test(value.trim())) {
      return { ok: false, reason: `token "${name}" is missing or not a #rrggbb hex` };
    }
    tokens[name] = value.trim();
  }

  // Dark themes only: the app's semantic status colors are tuned for dark
  // backgrounds, so a light background would leave them illegible.
  if (luminance(tokens.bg) > 0.13) {
    return { ok: false, reason: "the background is too light; produce a DARK theme (very dark background)" };
  }
  const textBg = contrast(tokens.text, tokens.bg);
  if (textBg < 7) {
    return { ok: false, reason: `text-on-background contrast is ${textBg.toFixed(1)}; it must be at least 7 (brighter text or darker bg)` };
  }
  const mutedBg = contrast(tokens.muted, tokens.bg);
  if (mutedBg < 4.5) {
    return { ok: false, reason: `muted-text contrast is ${mutedBg.toFixed(1)}; it must be at least 4.5 (brighten the muted color)` };
  }
  // Buttons render white text on the accent, so it must be deep enough.
  const whiteAccent = contrast("#ffffff", accent);
  if (whiteAccent < 4.0) {
    return { ok: false, reason: `white text on the accent has contrast ${whiteAccent.toFixed(1)}; make the accent deeper/darker (at least 4.0, avoid pale or pastel accents)` };
  }
  return { ok: true, theme: { label, accent, tokens } };
}
