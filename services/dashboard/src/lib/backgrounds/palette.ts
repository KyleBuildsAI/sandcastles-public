import type { Palette } from "./types";

// Read the live theme palette from the CSS custom properties Tailwind v4 emits
// from the @theme block. This is the seam that makes every engine theme-aware:
// the manager re-reads this whenever the theme changes (the sc-settings-changed
// event + a :root style MutationObserver) and hands the snapshot to draw().

function readVar(name: string, fallback: string): string {
  if (typeof document === "undefined") return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

/** Parse #rgb / #rrggbb (and a few rgb() cases) to a 0..255 triple. */
export function parseRgb(input: string): [number, number, number] {
  const s = input.trim();
  if (s.startsWith("#")) {
    let h = s.slice(1);
    if (h.length === 3) h = h.split("").map((c) => c + c).join("");
    if (h.length >= 6) {
      const n = parseInt(h.slice(0, 6), 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
  }
  const m = s.match(/rgba?\(([^)]+)\)/i);
  if (m) {
    const parts = m[1].split(",").map((x) => parseFloat(x));
    if (parts.length >= 3) return [parts[0] | 0, parts[1] | 0, parts[2] | 0];
  }
  return [10, 10, 10];
}

export function rgbaStr(rgb: [number, number, number], a: number): string {
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a})`;
}

/** Linear-ish mix of two rgb triples by t (0..1). */
export function mixRgb(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

function luminance(rgb: [number, number, number]): number {
  return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
}

export function readPalette(): Palette {
  const bg = readVar("--color-sc-bg", "#0a0a0a");
  const surface = readVar("--color-sc-surface", "#18181b");
  const elevated = readVar("--color-sc-elevated", "#27272a");
  const border = readVar("--color-sc-border", "#27272a");
  const borderStrong = readVar("--color-sc-border-strong", "#3f3f46");
  const text = readVar("--color-sc-text", "#fafafa");
  const muted = readVar("--color-sc-muted", "#a1a1aa");
  const accent = readVar("--color-sc-accent", "#2563EB");
  const accentHover = readVar("--color-sc-accent-hover", "#3B82F6");
  const rgb = {
    bg: parseRgb(bg),
    surface: parseRgb(surface),
    elevated: parseRgb(elevated),
    accent: parseRgb(accent),
    text: parseRgb(text),
    muted: parseRgb(muted),
  };
  const isLight = luminance(rgb.bg) > 0.5;
  // Engines are tuned for dark themes: they paint SUBTLE motion using the
  // surface/elevated/muted tokens, which are near-white in a light theme and
  // therefore vanish on the light background. Darken those motion colors
  // toward the (dark) text so the animation reads as dark ink on light paper -
  // the same contrast direction the dark themes get, just inverted. accent /
  // text already contrast, so they're left alone.
  if (isLight) {
    rgb.surface = mixRgb(rgb.surface, rgb.text, 0.5) as [number, number, number];
    rgb.elevated = mixRgb(rgb.elevated, rgb.text, 0.62) as [number, number, number];
    rgb.muted = mixRgb(rgb.muted, rgb.text, 0.42) as [number, number, number];
  }
  return {
    bg, surface, elevated, border, borderStrong, text, muted, accent, accentHover,
    rgb,
    isLight,
  };
}
