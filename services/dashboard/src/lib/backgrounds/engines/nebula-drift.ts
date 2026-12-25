import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb } from "../palette";
import { bakeDisc, fsin, hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const str = (p: EngineParams, k: string, d: string) => (typeof p[k] === "string" ? (p[k] as string) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const TAU = Math.PI * 2;

/* ============================ nebula-drift ============================ */
// Huge soft radial blobs anchored near the viewport thirds, wandering on
// closed Lissajous paths (peak drift 5-8 px/s) and breathing +/-15% on a
// 40-60s sinusoid. Discs are baked at half resolution in init() and
// scale-blitted per frame, so the whole frame is a handful of drawImage calls.
interface NebulaState {
  n: number;
  discs: HTMLCanvasElement[];
  baseR: Float32Array;
  ax: Float32Array; ay: Float32Array;
  amp: Float32Array; tx: Float32Array; ty: Float32Array; px: Float32Array; py: Float32Array;
  bT: Float32Array; bP: Float32Array;
  w: number; h: number;
}
export const nebulaDrift: BackgroundEngine = {
  key: "nebula-drift",
  name: "Nebula Drift",
  blurb: "Huge soft color clouds wandering and breathing at a glacial pace.",
  paramSchema: [
    { name: "blobs", type: "number", min: 2, max: 6, step: 1, default: 4, label: "Blobs" },
    { name: "size", type: "number", min: 0.6, max: 1.4, step: 0.05, default: 1, label: "Blob size" },
    { name: "drift", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Drift" },
    { name: "breathe", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Breathing" },
    { name: "coloring", type: "enum", options: ["duo", "accent", "muted"], default: "duo", label: "Coloring" },
  ],
  init(w, h, p, pal) {
    const n = Math.round(num(p, "blobs", 4));
    const size = num(p, "size", 1);
    const coloring = str(p, "coloring", "duo");
    const discs: HTMLCanvasElement[] = [];
    const baseR = new Float32Array(n), ax = new Float32Array(n), ay = new Float32Array(n);
    const amp = new Float32Array(n), tx = new Float32Array(n), ty = new Float32Array(n);
    const px = new Float32Array(n), py = new Float32Array(n), bT = new Float32Array(n), bP = new Float32Array(n);
    const minDim = Math.min(w, h);
    // Anchor cycle: near the four viewport thirds intersections, with jitter.
    const thirds: [number, number][] = [[1 / 3, 1 / 3], [2 / 3, 1 / 3], [1 / 3, 2 / 3], [2 / 3, 2 / 3]];
    for (let i = 0; i < n; i++) {
      baseR[i] = minDim * lerp(0.45, 0.7, hash01(i + 3)) * size;
      const anchor = thirds[i % thirds.length];
      ax[i] = w * (anchor[0] + (hash01(i + 13) - 0.5) * 0.16);
      ay[i] = h * (anchor[1] + (hash01(i + 29) - 0.5) * 0.16);
      amp[i] = lerp(80, 140, hash01(i + 41));
      // Period from amplitude so peak Lissajous speed stays 5-8 px/s.
      const v = lerp(5, 8, hash01(i + 59));
      tx[i] = (TAU * amp[i]) / v;
      ty[i] = tx[i] * lerp(1.15, 1.5, hash01(i + 71));
      px[i] = hash01(i + 83) * TAU;
      py[i] = hash01(i + 97) * TAU;
      bT[i] = lerp(40, 60, hash01(i + 113));
      bP[i] = hash01(i + 127) * TAU;
      const tint = coloring === "accent" ? pal.rgb.accent : coloring === "muted" ? pal.rgb.muted : i % 2 === 0 ? pal.rgb.accent : pal.rgb.muted;
      // Premix slightly toward bg so overlapping blobs never build past a
      // gentle lift; the falloff itself lives in the baked disc.
      const core = mixRgb(tint, pal.rgb.bg, 0.1);
      discs.push(bakeDisc(baseR[i], core, 0.85)); // half-res: disc width = radius
    }
    return { n, discs, baseR, ax, ay, amp, tx, ty, px, py, bT, bP, w, h } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as NebulaState;
    const { ctx } = d;
    const depth = num(d.params, "breathe", 0.5) * 0.15;
    const driftMul = lerp(0.4, 1.6, num(d.params, "drift", 0.5));
    // Calibrated for the default intensity (0.4): ~0.1 core lift per blob so
    // the clouds read as a clearly visible calm glow, not wallpaper noise.
    // Hard-capped so the intensity ceiling cannot blow past readability.
    ctx.globalAlpha = Math.min(0.16, 0.28 * d.intensity);
    for (let i = 0; i < s.n; i++) {
      const ox = fsin((TAU * d.t * driftMul) / s.tx[i] + s.px[i]) * s.amp[i];
      const oy = fsin((TAU * d.t * driftMul) / s.ty[i] + s.py[i]) * s.amp[i];
      const scale = 1 + fsin((TAU * d.t) / s.bT[i] + s.bP[i]) * depth;
      const dsz = s.baseR[i] * 2 * scale;
      ctx.drawImage(s.discs[i], s.ax[i] + ox - dsz / 2, s.ay[i] + oy - dsz / 2, dsz, dsz);
    }
    ctx.globalAlpha = 1;
  },
};
