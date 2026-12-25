import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const TAU = Math.PI * 2;
const MAX_DOTS = 700;
const BUCKETS = 8;
const LUT_N = 1024;

/* ============================ grid-tide ============================ */
// A stationary square dot lattice with one broad diagonal brightness wave
// rolling bottom-left to top-right. Dots never move; the only animated
// quantity is per-dot brightness, resolved through a 1024-entry phase LUT
// (one subtract, one wrap, one read per dot) into 8 precomputed color
// buckets, then batch-filled (max 8 fill calls per frame, no allocations).
interface TideState {
  n: number;
  x: Float32Array; y: Float32Array; projNorm: Float32Array;
  lut: Uint8Array;
  bucketOf: Uint8Array; bucketIdx: Int32Array; bucketCount: Int32Array;
  colors: string[]; alphas: Float32Array;
  waveL: number; speed: number;
  dot: number;
}
export const gridTide: BackgroundEngine = {
  key: "grid-tide",
  name: "Grid Tide",
  blurb: "A quiet dot lattice with one broad brightness wave rolling through it.",
  paramSchema: [
    { name: "density", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Density" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Wave speed" },
    { name: "crest", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Crest width" },
    { name: "highlight", type: "number", min: 0, max: 1, step: 0.05, default: 0.7, label: "Highlight" },
  ],
  init(w, h, p, pal) {
    // Clean circuitry lattice, centered, spacing tuned to the hard cap.
    let spacing = lerp(64, 40, num(p, "density", 0.5));
    let cols = Math.max(1, Math.floor(w / spacing));
    let rows = Math.max(1, Math.floor(h / spacing));
    while (cols * rows > MAX_DOTS) {
      spacing *= 1.05;
      cols = Math.max(1, Math.floor(w / spacing));
      rows = Math.max(1, Math.floor(h / spacing));
    }
    const n = cols * rows;
    const x = new Float32Array(n), y = new Float32Array(n), projNorm = new Float32Array(n);
    const mx = (w - (cols - 1) * spacing) / 2, my = (h - (rows - 1) * spacing) / 2;
    const waveL = 1.5 * (w + h) * 0.7071;
    const projCenter = (w / 2 - h / 2) * 0.7071;
    for (let i = 0; i < n; i++) {
      const gx = mx + (i % cols) * spacing, gy = my + ((i / cols) | 0) * spacing;
      x[i] = gx; y[i] = gy;
      // +256 centers the sine peak on the canvas at t = 0 (visible crest in
      // the reduced-motion static frame).
      projNorm[i] = (((gx - gy) * 0.7071 - projCenter) / waveL) * LUT_N + 256;
    }
    // Crest-shaping LUT: brightness confined to a broad band, quiet elsewhere.
    const crestLo = lerp(0.75, 0.55, num(p, "crest", 0.5));
    const lut = new Uint8Array(LUT_N);
    for (let k = 0; k < LUT_N; k++) {
      const wv = 0.5 + 0.5 * Math.sin((TAU * k) / LUT_N);
      const tt = Math.max(0, Math.min(1, (wv - crestLo) / (0.95 - crestLo)));
      const c = tt * tt * (3 - 2 * tt);
      lut[k] = Math.min(BUCKETS - 1, (c * BUCKETS) | 0);
    }
    const base = mixRgb(pal.rgb.muted, pal.rgb.bg, 0.15);
    const crestC = mixRgb(pal.rgb.accent, pal.rgb.bg, 0.1);
    const highlight = num(p, "highlight", 0.7);
    const colors: string[] = [];
    const alphas = new Float32Array(BUCKETS);
    for (let k = 0; k < BUCKETS; k++) {
      const f = k / (BUCKETS - 1);
      const rgb = mixRgb(base, crestC, f * highlight);
      colors.push(rgbaStr([rgb[0] | 0, rgb[1] | 0, rgb[2] | 0], 1));
      alphas[k] = lerp(0.25, 0.75, f * highlight);
    }
    return {
      n, x, y, projNorm, lut,
      bucketOf: new Uint8Array(n), bucketIdx: new Int32Array(n), bucketCount: new Int32Array(BUCKETS),
      colors, alphas,
      waveL, speed: lerp(12, 15, hash01(97)) * lerp(0.5, 1.5, num(p, "speed", 0.5)),
      dot: 3,
    } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as TideState;
    const { ctx } = d;
    const offset = ((d.t * s.speed) / s.waveL) * LUT_N;
    s.bucketCount.fill(0);
    for (let i = 0; i < s.n; i++) {
      const k = (((s.projNorm[i] - offset) % LUT_N) + LUT_N) % LUT_N;
      const b = s.lut[k | 0];
      s.bucketOf[i] = b;
      s.bucketCount[b]++;
    }
    let acc = 0;
    for (let k = 0; k < BUCKETS; k++) { const c = s.bucketCount[k]; s.bucketCount[k] = acc; acc += c; }
    for (let i = 0; i < s.n; i++) s.bucketIdx[s.bucketCount[s.bucketOf[i]]++] = i;
    let start = 0;
    const half = s.dot / 2;
    for (let k = 0; k < BUCKETS; k++) {
      const end = s.bucketCount[k];
      if (end > start) {
        ctx.globalAlpha = Math.min(1, s.alphas[k] * d.intensity * 2.2);
        ctx.fillStyle = s.colors[k];
        ctx.beginPath();
        for (let j = start; j < end; j++) {
          const i = s.bucketIdx[j];
          ctx.rect(s.x[i] - half, s.y[i] - half, s.dot, s.dot);
        }
        ctx.fill();
      }
      start = end;
    }
    ctx.globalAlpha = 1;
  },
};
