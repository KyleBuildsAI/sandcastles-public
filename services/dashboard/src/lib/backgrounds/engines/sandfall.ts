import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const COLS = 128;
const CAP_H = 24;
const SOURCES = 3;
const DIFFUSION = 2.0; // /s; explicit Euler stable because dt is clamped 0.1
const EROSION = 0.004; // /s; ~4 minute melt so piles outlive their source

/* ============================ sandfall ============================ */
// Grains trickle from invisible pour points, sway down, and settle into a
// live 128-column heightfield along the bottom that slumps (diffusion) and
// slowly erodes flat (decay). Deposition and erosion reach equilibrium, so
// it runs forever without repeating. The dune fills AFTER the grains each
// frame, so a landing grain is covered by the surface the moment it
// deposits - it visibly sinks into the sand.
interface SandState {
  height: Float32Array; next: Float32Array;
  srcX: Float32Array; srcT: Float32Array;
  n: number;
  gx: Float32Array; gy: Float32Array; vy: Float32Array; amp: Float32Array; omega: Float32Array; phase: Float32Array; age: Float32Array;
  grainStr: string; duneGrad: CanvasGradient | null; gradKey: string;
  rng: number;
  w: number; h: number;
}

function respawnGrain(s: SandState, i: number): void {
  const src = (hash01(++s.rng) * SOURCES) | 0;
  s.gx[i] = Math.max(2, Math.min(s.w - 2, s.srcX[src] + lerp(-30, 30, hash01(++s.rng))));
  s.gy[i] = lerp(-40, -10, hash01(++s.rng));
  s.vy[i] = lerp(12, 18, hash01(++s.rng));
  s.amp[i] = lerp(3, 5, hash01(++s.rng));
  s.omega[i] = lerp(0.9, 1.3, hash01(++s.rng));
  s.phase[i] = hash01(++s.rng) * Math.PI * 2;
  s.age[i] = 0;
}

export const sandfall: BackgroundEngine = {
  key: "sandfall",
  name: "Sandfall",
  blurb: "Grains trickling down to build a low dune that slumps and slowly melts.",
  paramSchema: [
    { name: "flow", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Grain flow" },
    { name: "presence", type: "number", min: 0, max: 1, step: 0.05, default: 0.6, label: "Presence" },
  ],
  init(w, h, p, pal) {
    const auto = Math.max(25, Math.min(40, Math.round((w * h) / 38000)));
    const n = Math.max(12, Math.min(40, Math.round(auto * lerp(0.6, 1.3, num(p, "flow", 0.5)))));
    const grainRgb = mixRgb(pal.rgb.accent, pal.rgb.bg, 0.15) as [number, number, number];
    const s: SandState = {
      height: new Float32Array(COLS), next: new Float32Array(COLS),
      srcX: new Float32Array(SOURCES), srcT: new Float32Array(SOURCES),
      n,
      gx: new Float32Array(n), gy: new Float32Array(n), vy: new Float32Array(n),
      amp: new Float32Array(n), omega: new Float32Array(n), phase: new Float32Array(n), age: new Float32Array(n),
      grainStr: rgbaStr(grainRgb, 1), duneGrad: null, gradKey: "",
      rng: 12007,
      w, h,
    };
    for (let src = 0; src < SOURCES; src++) {
      s.srcX[src] = lerp(0.06, 0.94, hash01(++s.rng)) * w;
      s.srcT[src] = lerp(15, 35, hash01(++s.rng));
    }
    // Pre-roll: three gaussian bumps so the first frame shows a formed dune.
    for (let bump = 0; bump < 3; bump++) {
      const center = lerp(10, 117, hash01(++s.rng));
      const ampl = lerp(6, 14, hash01(++s.rng));
      for (let i = 0; i < COLS; i++) {
        s.height[i] = Math.min(CAP_H, s.height[i] + ampl * Math.exp(-((i - center) ** 2) / 72));
      }
    }
    // Pre-roll grains mid-fall.
    for (let i = 0; i < n; i++) {
      respawnGrain(s, i);
      s.gy[i] = lerp(-40, 0.85 * h, hash01(++s.rng));
      s.age[i] = (s.gy[i] + 40) / s.vy[i];
    }
    return s as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as SandState;
    const { ctx, palette } = d;
    const dt = Math.min(0.1, d.dt);
    const cw = s.w / COLS;
    if (!d.reducedMotion) {
      // Sources wander on their residence timers (relocation is invisible).
      for (let src = 0; src < SOURCES; src++) {
        s.srcT[src] -= dt;
        if (s.srcT[src] <= 0) {
          s.srcX[src] = lerp(0.06, 0.94, hash01(++s.rng)) * s.w;
          s.srcT[src] = lerp(15, 35, hash01(++s.rng));
        }
      }
      // Grains fall, sway, land, deposit.
      for (let i = 0; i < s.n; i++) {
        s.age[i] += dt;
        s.gy[i] += s.vy[i] * dt;
        const drawX = s.gx[i] + s.amp[i] * Math.sin(s.omega[i] * s.age[i] + s.phase[i]);
        const col = Math.max(0, Math.min(COLS - 1, (drawX / cw) | 0));
        if (s.gy[i] >= s.h - s.height[col] - 1) {
          s.height[col] = Math.min(CAP_H, s.height[col] + 1.5);
          if (col > 0) s.height[col - 1] = Math.min(CAP_H, s.height[col - 1] + 0.75);
          if (col < COLS - 1) s.height[col + 1] = Math.min(CAP_H, s.height[col + 1] + 0.75);
          respawnGrain(s, i);
        }
      }
      // Diffusion (slump) + erosion (melt), ping-ponged.
      for (let i = 0; i < COLS; i++) {
        const left = s.height[i > 0 ? i - 1 : 0];
        const right = s.height[i < COLS - 1 ? i + 1 : COLS - 1];
        let v = s.height[i]
          + DIFFUSION * dt * (left + right - 2 * s.height[i])
          - EROSION * dt * s.height[i];
        if (v < 0) v = 0;
        s.next[i] = v;
      }
      const tmp = s.height; s.height = s.next; s.next = tmp;
    }
    // Grains first...
    const presence = num(d.params, "presence", 0.6);
    ctx.globalAlpha = Math.min(0.7, 0.6 * d.intensity * 2.2 * presence);
    ctx.fillStyle = s.grainStr;
    ctx.beginPath();
    for (let i = 0; i < s.n; i++) {
      if (s.gy[i] < -4 || s.gy[i] > s.h) continue;
      const drawX = s.gx[i] + s.amp[i] * Math.sin(s.omega[i] * s.age[i] + s.phase[i]);
      ctx.rect(drawX - 1, s.gy[i] - 1, 2, 2);
    }
    ctx.fill();
    // ...then the dune covers them the frame they deposit.
    const gradKey = palette.rgb.bg.join(",") + "|" + palette.rgb.muted.join(",");
    if (!s.duneGrad || s.gradKey !== gradKey) {
      const top = mixRgb(palette.rgb.bg, palette.rgb.muted, 0.12) as [number, number, number];
      const bottom = mixRgb(palette.rgb.bg, palette.rgb.muted, 0.28) as [number, number, number];
      const grad = ctx.createLinearGradient(0, s.h - 30, 0, s.h);
      grad.addColorStop(0, rgbaStr([top[0] | 0, top[1] | 0, top[2] | 0], 1));
      grad.addColorStop(1, rgbaStr([bottom[0] | 0, bottom[1] | 0, bottom[2] | 0], 1));
      s.duneGrad = grad;
      s.gradKey = gradKey;
    }
    ctx.globalAlpha = 1;
    ctx.fillStyle = s.duneGrad;
    ctx.beginPath();
    ctx.moveTo(0.5 * cw, s.h - s.height[0]);
    for (let i = 1; i < COLS; i++) ctx.lineTo((i + 0.5) * cw, s.h - s.height[i]);
    ctx.lineTo(s.w, s.h + 4);
    ctx.lineTo(0, s.h + 4);
    ctx.closePath();
    ctx.fill();
  },
};
