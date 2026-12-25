import { rgbaStr } from "../palette";

// Shared baking helpers. Every engine bakes its color-dependent art ONCE here
// (on init / theme change) and blits it per frame, so no per-frame gradients or
// shadowBlur ever run. Keeps the catalog cheap on a software canvas.

export function makeCanvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

/** A soft radial disc (core -> transparent) baked to its own canvas. The whole
 *  falloff lives in the baked gradient, so drawing a mote is one integer blit. */
export function bakeDisc(size: number, rgb: [number, number, number], coreAlpha: number): HTMLCanvasElement {
  const s = Math.max(4, Math.round(size));
  const c = makeCanvas(s, s);
  const g = c.getContext("2d")!;
  const r = s / 2;
  const grad = g.createRadialGradient(r, r, 0, r, r, r);
  grad.addColorStop(0, rgbaStr(rgb, coreAlpha));
  grad.addColorStop(0.45, rgbaStr(rgb, coreAlpha * 0.5));
  grad.addColorStop(1, rgbaStr(rgb, 0));
  g.fillStyle = grad;
  g.fillRect(0, 0, s, s);
  return c;
}

/** A soft-edged 1D gradient strip (transparent -> color -> transparent) for the
 *  grid-pulse / orbit sweep highlights, baked once. */
export function bakeStrip(w: number, h: number, rgb: [number, number, number], peak: number, vertical: boolean): HTMLCanvasElement {
  const c = makeCanvas(w, h);
  const g = c.getContext("2d")!;
  const grad = vertical ? g.createLinearGradient(0, 0, 0, h) : g.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, rgbaStr(rgb, 0));
  grad.addColorStop(0.5, rgbaStr(rgb, peak));
  grad.addColorStop(1, rgbaStr(rgb, 0));
  g.fillStyle = grad;
  g.fillRect(0, 0, w, h);
  return c;
}

// Cheap sine lookup (engines call this thousands of times/frame in the worst
// case; Math.sin is fine but the table removes any doubt on the old target).
const SIN_N = 1024;
const SIN: Float32Array = (() => {
  const a = new Float32Array(SIN_N);
  for (let i = 0; i < SIN_N; i++) a[i] = Math.sin((i / SIN_N) * Math.PI * 2);
  return a;
})();
const TAU = Math.PI * 2;
export function fsin(x: number): number {
  let i = Math.floor((x / TAU) * SIN_N) % SIN_N;
  if (i < 0) i += SIN_N;
  return SIN[i];
}
export function fcos(x: number): number {
  return fsin(x + Math.PI / 2);
}

/** Deterministic per-index pseudo-random in [0,1) (stable scatter without a
 *  stored RNG; varies by index so fields don't look gridded). */
export function hash01(i: number): number {
  let h = (i * 2654435761) >>> 0;
  h ^= h >>> 15;
  h = (h * 2246822519) >>> 0;
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}
