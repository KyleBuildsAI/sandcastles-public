import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const TAU = Math.PI * 2;
const LAYERS = 4;

/* ============================ sine-stack ============================ */
// Four stacked sine ribbons scroll horizontally at offset speeds along the
// bottom of the viewport - layered tide silhouettes with parallax. Fills are
// OPAQUE premixed steps (a translucent fill over a premix double-attenuates
// to nothing); each edge gets a 1px accent "kiss". Baseline gaps always
// exceed the max combined excursion of adjacent layers, so bands pinch but
// never cross. Colors rebuild only when the intensity value changes (the
// palette path reinits the engine), keeping frames allocation-free.
interface SineState {
  baseY: Float32Array; amp1: Float32Array; amp2: Float32Array;
  l1: Float32Array; l2: Float32Array; p1: Float32Array; p2: Float32Array; v: Float32Array;
  xs: Float32Array; samples: number; step: number;
  fills: string[]; kiss: string; lastInt: number;
  bgRgb: [number, number, number]; mutedRgb: [number, number, number]; accentRgb: [number, number, number];
  w: number; h: number;
}

function rebuildColors(s: SineState, intensity: number): void {
  // Opaque premixed band steps; deepened with intensity (capped for text).
  const boost = Math.min(1.75, intensity / 0.4);
  const mixes = [0.08, 0.12, 0.16, 0.2];
  s.fills = mixes.map((m) => {
    const rgb = mixRgb(s.bgRgb, s.mutedRgb, Math.min(0.3, m * boost));
    return rgbaStr([rgb[0] | 0, rgb[1] | 0, rgb[2] | 0], 1);
  });
  const kissRgb = mixRgb(s.accentRgb, s.bgRgb, 0.3);
  s.kiss = rgbaStr([kissRgb[0] | 0, kissRgb[1] | 0, kissRgb[2] | 0], Math.min(0.7, 1.3 * intensity));
  s.lastInt = intensity;
}

export const sineStack: BackgroundEngine = {
  key: "sine-stack",
  name: "Sine Stack",
  blurb: "Layered tide silhouettes drifting at offset speeds along the bottom.",
  paramSchema: [
    { name: "coverage", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Height" },
    { name: "amplitude", type: "number", min: 0.5, max: 1.5, step: 0.05, default: 1, label: "Wave height" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Drift speed" },
  ],
  init(w, h, p, pal) {
    const scale = Math.max(0.6, Math.min(1, h / 900)) * num(p, "amplitude", 1);
    const topBase = lerp(0.68, 0.52, num(p, "coverage", 0.5));
    const amps = [8, 12, 16, 22];
    const speeds = [6, 8, 10, 12];
    const spMul = lerp(0.5, 1.5, num(p, "speed", 0.5));
    const baseY = new Float32Array(LAYERS), amp1 = new Float32Array(LAYERS), amp2 = new Float32Array(LAYERS);
    const l1 = new Float32Array(LAYERS), l2 = new Float32Array(LAYERS), p1 = new Float32Array(LAYERS), p2 = new Float32Array(LAYERS), v = new Float32Array(LAYERS);
    for (let i = 0; i < LAYERS; i++) {
      baseY[i] = h * (topBase + 0.08 * i);
      const A = amps[i] * scale;
      amp1[i] = 0.65 * A; amp2[i] = 0.35 * A;
      l1[i] = lerp(520, 880, hash01(i + 11));
      l2[i] = l1[i] / 1.618;
      p1[i] = hash01(i + 31) * TAU;
      p2[i] = hash01(i + 53) * TAU;
      v[i] = speeds[i] * spMul;
    }
    const step = Math.max(16, w / 96);
    const samples = Math.ceil((w + 2 * step) / step) + 1;
    const s: SineState = {
      baseY, amp1, amp2, l1, l2, p1, p2, v,
      xs: new Float32Array(samples), samples, step,
      fills: [], kiss: "", lastInt: -1,
      bgRgb: pal.rgb.bg, mutedRgb: pal.rgb.muted, accentRgb: pal.rgb.accent,
      w, h,
    };
    for (let k = 0; k < samples; k++) s.xs[k] = -step + k * step;
    return s as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as SineState;
    const { ctx } = d;
    if (s.lastInt !== d.intensity) rebuildColors(s, d.intensity);
    for (let i = 0; i < LAYERS; i++) {
      const off = s.v[i] * d.t;
      // Fill: silhouette down to below the bottom edge; nearer layers occlude.
      ctx.fillStyle = s.fills[i];
      ctx.beginPath();
      for (let k = 0; k < s.samples; k++) {
        const x = s.xs[k];
        const y = s.baseY[i]
          + s.amp1[i] * Math.sin((TAU * (x + off)) / s.l1[i] + s.p1[i])
          + s.amp2[i] * Math.sin((TAU * (x + off)) / s.l2[i] + s.p2[i]);
        if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.lineTo(s.w + s.step, s.h + 4);
      ctx.lineTo(-s.step, s.h + 4);
      ctx.closePath();
      ctx.fill();
      // Crest kiss: 1px accent stroke along the same edge.
      ctx.strokeStyle = s.kiss;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let k = 0; k < s.samples; k++) {
        const x = s.xs[k];
        const y = s.baseY[i]
          + s.amp1[i] * Math.sin((TAU * (x + off)) / s.l1[i] + s.p1[i])
          + s.amp2[i] * Math.sin((TAU * (x + off)) / s.l2[i] + s.p2[i]);
        if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  },
};
