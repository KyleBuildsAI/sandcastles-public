/**
 * Lightweight, device-aware sizing for long lists. Rather than mounting every
 * row (which is what makes content-heavy pages lag), pages render a bounded
 * window and grow it on demand. The initial window scales to the device's
 * capability so a weak phone renders fewer nodes up front than a desktop.
 */
export function adaptivePageSize(base = 48): number {
  if (typeof navigator === "undefined") return base;
  const cores = (navigator as Navigator & { hardwareConcurrency?: number }).hardwareConcurrency ?? 4;
  const mem = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 4;
  // Weakest tier (few cores / little RAM): render ~half. Strong desktop: 1.5x.
  if (cores <= 4 || mem <= 4) return Math.max(16, Math.round(base * 0.5));
  if (cores >= 12 && mem >= 8) return Math.round(base * 1.5);
  return base;
}
