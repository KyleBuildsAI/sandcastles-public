import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const SLOTS = 3;
const PROFILE_N = 96;
const BUCKETS = 8;
const quintic = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);

/* ============================ dune-dolly ============================ */
// Endless forward glide over three dune silhouettes. Each layer is born as a
// faint ridge at the horizon, swells and accelerates toward the viewer
// (v = 3 + 7f px/s), and slides out below the viewport while a respawn fades
// in at the back. Fills are opaque premixed brightness steps (translucent
// fills over a premix double-attenuate to nothing); the ridge is a 1px
// accent hairline stroked after the fill.
interface DuneState {
  f: Float32Array;
  profiles: Float32Array[]; // SLOTS x PROFILE_N normalized ridge heights
  horizonY: number; a0: number; a1: number; travel: number;
  scratchX: Float32Array; scratchY: Float32Array;
  order: number[];
  fills: string[]; ridge: string; lastInt: number;
  bgRgb: [number, number, number]; mutedRgb: [number, number, number]; accentRgb: [number, number, number];
  rng: number; speedMul: number;
  w: number; h: number;
}

function regenProfile(dst: Float32Array, rngBase: number): void {
  // 1D value noise: 6-cell octave + 12-cell octave at 0.35, normalized 0..1.
  const lat1: number[] = [];
  const lat2: number[] = [];
  for (let i = 0; i < 7; i++) lat1.push(hash01(rngBase + i));
  for (let i = 0; i < 13; i++) lat2.push(hash01(rngBase + 100 + i));
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < PROFILE_N; i++) {
    const u1 = (i / (PROFILE_N - 1)) * 6;
    const i1 = Math.min(5, u1 | 0);
    const n1 = lerp(lat1[i1], lat1[i1 + 1], quintic(u1 - i1));
    const u2 = (i / (PROFILE_N - 1)) * 12;
    const i2 = Math.min(11, u2 | 0);
    const n2 = lerp(lat2[i2], lat2[i2 + 1], quintic(u2 - i2));
    const v = n1 + 0.35 * n2;
    dst[i] = v;
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  const span = mx - mn || 1;
  for (let i = 0; i < PROFILE_N; i++) dst[i] = (dst[i] - mn) / span;
}

function rebuildColors(s: DuneState, intensity: number): void {
  const boost = Math.min(1.75, intensity / 0.4);
  s.fills = [];
  for (let k = 0; k < BUCKETS; k++) {
    const m = Math.min(0.3, (0.06 + 0.12 * (k / (BUCKETS - 1))) * boost);
    const rgb = mixRgb(s.bgRgb, s.mutedRgb, m);
    s.fills.push(rgbaStr([rgb[0] | 0, rgb[1] | 0, rgb[2] | 0], 1));
  }
  const ridgeRgb = mixRgb(s.accentRgb, s.bgRgb, 0.3);
  s.ridge = rgbaStr([ridgeRgb[0] | 0, ridgeRgb[1] | 0, ridgeRgb[2] | 0], Math.min(0.7, 1.3 * intensity));
  s.lastInt = intensity;
}

export const duneDolly: BackgroundEngine = {
  key: "dune-dolly",
  name: "Dune Dolly",
  blurb: "A slow forward glide over endless dunes rolling up from the horizon.",
  paramSchema: [
    { name: "horizon", type: "number", min: 0.35, max: 0.65, step: 0.05, default: 0.5, label: "Horizon" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Glide speed" },
    { name: "relief", type: "number", min: 0.5, max: 1.5, step: 0.05, default: 1, label: "Dune height" },
  ],
  init(w, h, p, pal) {
    const horizonY = num(p, "horizon", 0.5) * h;
    const relief = num(p, "relief", 1);
    const a0 = Math.max(8, Math.min(18, 0.015 * h)) * relief;
    const a1 = Math.max(24, Math.min(48, 0.05 * h)) * relief;
    const s: DuneState = {
      f: new Float32Array(SLOTS),
      profiles: [new Float32Array(PROFILE_N), new Float32Array(PROFILE_N), new Float32Array(PROFILE_N)],
      horizonY, a0, a1,
      travel: h - horizonY + a1 + 8,
      scratchX: new Float32Array(PROFILE_N), scratchY: new Float32Array(PROFILE_N),
      order: [0, 1, 2],
      fills: [], ridge: "", lastInt: -1,
      bgRgb: pal.rgb.bg, mutedRgb: pal.rgb.muted, accentRgb: pal.rgb.accent,
      rng: 5309, speedMul: lerp(0.5, 1.6, num(p, "speed", 0.5)),
      w, h,
    };
    const stagger = [0.12, 0.45, 0.78];
    for (let i = 0; i < SLOTS; i++) {
      s.f[i] = stagger[i];
      regenProfile(s.profiles[i], (s.rng += 977));
    }
    return s as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as DuneState;
    const { ctx } = d;
    if (s.lastInt !== d.intensity) rebuildColors(s, d.intensity);
    const dt = Math.min(0.1, d.dt) * s.speedMul;
    if (!d.reducedMotion) {
      for (let i = 0; i < SLOTS; i++) {
        const v = 3 + 7 * s.f[i]; // the dolly: near layers move faster
        s.f[i] += (v / s.travel) * dt;
        if (s.f[i] >= 1) {
          s.f[i] = 0;
          regenProfile(s.profiles[i], (s.rng += 977));
        }
      }
    }
    // Far layers first so nearer opaque fills occlude them.
    s.order.sort((a, b) => s.f[a] - s.f[b]);
    const cx = s.w / 2;
    for (const idx of s.order) {
      const f = s.f[idx];
      const baseY = s.horizonY + f * s.travel;
      const amp = s.a0 + (s.a1 - s.a0) * f;
      const xspan = s.w * (1 + 0.3 * f);
      const profile = s.profiles[idx];
      for (let i = 0; i < PROFILE_N; i++) {
        s.scratchX[i] = cx + (i / (PROFILE_N - 1) - 0.5) * xspan;
        s.scratchY[i] = baseY - amp * profile[i];
      }
      const fadeIn = f < 0.08 ? f / 0.08 : 1;
      if (fadeIn < 1) ctx.globalAlpha = fadeIn;
      ctx.fillStyle = s.fills[Math.min(BUCKETS - 1, (f * BUCKETS) | 0)];
      ctx.beginPath();
      ctx.moveTo(s.scratchX[0], s.scratchY[0]);
      for (let i = 1; i < PROFILE_N; i++) ctx.lineTo(s.scratchX[i], s.scratchY[i]);
      ctx.lineTo(s.scratchX[PROFILE_N - 1], s.h + 4);
      ctx.lineTo(s.scratchX[0], s.h + 4);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = s.ridge;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(s.scratchX[0], s.scratchY[0]);
      for (let i = 1; i < PROFILE_N; i++) ctx.lineTo(s.scratchX[i], s.scratchY[i]);
      ctx.stroke();
      if (fadeIn < 1) ctx.globalAlpha = 1;
    }
  },
};
