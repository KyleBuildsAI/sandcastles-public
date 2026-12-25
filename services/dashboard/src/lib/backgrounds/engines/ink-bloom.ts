import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const TAU = Math.PI * 2;
const LOBES = 8;
const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const COS8: number[] = [];
const SIN8: number[] = [];
for (let i = 0; i < LOBES; i++) { COS8.push(Math.cos((i * TAU) / LOBES)); SIN8.push(Math.sin((i * TAU) / LOBES)); }

/* ============================ ink-bloom ============================ */
// Every so often a soft irregular blot fades in, diffuses outward with a
// wobbling 8-lobe edge (midpoint quadratics), and dissolves. Fully event-
// driven: two preallocated slots, an 8-15s spawn cadence, and long quiet
// stretches are part of the design. Centers never translate; the radial
// diffusion is the mechanic. Gradients are per active bloom per frame (max
// 2, the nebula-drift policy); everything else comes from caches.
interface Bloom {
  active: boolean; fam: number;
  cx: number; cy: number; age: number; life: number; r0: number; growth: number;
  base: Float32Array; wobAmp: Float32Array; wobOmega: Float32Array; wobPhase: Float32Array;
}
interface InkState {
  blooms: Bloom[];
  nextSpawnIn: number; rng: number; rmax: number;
  scratch: Float32Array;
  mutedRgb: [number, number, number]; accentRgb: [number, number, number];
  w: number; h: number;
}

function spawnBloom(s: InkState, slot: Bloom, preAge: number): void {
  slot.active = true;
  slot.fam = hash01(++s.rng) < 0.15 ? 1 : 0;
  slot.life = lerp(9, 12, hash01(++s.rng));
  slot.r0 = lerp(20, 32, hash01(++s.rng));
  slot.growth = lerp(8, 12, hash01(++s.rng));
  if (slot.r0 + slot.growth * slot.life > s.rmax) slot.growth = (s.rmax - slot.r0) / slot.life;
  slot.age = preAge * slot.life;
  // Position inside a 10% inset, kept away from the other live bloom.
  const other = s.blooms[0] === slot ? s.blooms[1] : s.blooms[0];
  let bx = 0, by = 0, bestD = -1;
  for (let c = 0; c < 12; c++) {
    const cx = lerp(0.1, 0.9, hash01(++s.rng)) * s.w;
    const cy = lerp(0.1, 0.9, hash01(++s.rng)) * s.h;
    if (!other.active) { bx = cx; by = cy; break; }
    const finalA = (slot.r0 + slot.growth * slot.life) * 1.12;
    const finalB = (other.r0 + other.growth * other.life) * 1.12;
    const dist = Math.sqrt((cx - other.cx) ** 2 + (cy - other.cy) ** 2);
    if (dist >= 0.7 * (finalA + finalB)) { bx = cx; by = cy; bestD = Infinity; break; }
    if (dist > bestD) { bestD = dist; bx = cx; by = cy; }
  }
  slot.cx = bx; slot.cy = by;
  for (let i = 0; i < LOBES; i++) {
    slot.base[i] = lerp(0.88, 1.12, hash01(++s.rng));
    slot.wobAmp[i] = lerp(0.025, 0.04, hash01(++s.rng));
    slot.wobOmega[i] = TAU / lerp(6, 9, hash01(++s.rng));
    slot.wobPhase[i] = hash01(++s.rng) * TAU;
  }
}

export const inkBloom: BackgroundEngine = {
  key: "ink-bloom",
  name: "Ink Bloom",
  blurb: "Occasional soft blots that diffuse outward, wobble gently, and dissolve.",
  paramSchema: [
    { name: "cadence", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Frequency" },
    { name: "size", type: "number", min: 0.6, max: 1.4, step: 0.05, default: 1, label: "Blot size" },
    { name: "strength", type: "number", min: 0, max: 1, step: 0.05, default: 0.6, label: "Ink strength" },
  ],
  init(w, h, p, pal) {
    const mkBloom = (): Bloom => ({
      active: false, fam: 0, cx: 0, cy: 0, age: 0, life: 10, r0: 24, growth: 10,
      base: new Float32Array(LOBES), wobAmp: new Float32Array(LOBES), wobOmega: new Float32Array(LOBES), wobPhase: new Float32Array(LOBES),
    });
    const s: InkState = {
      blooms: [mkBloom(), mkBloom()],
      nextSpawnIn: lerp(2, 6, hash01(3001)),
      rng: 4001,
      rmax: Math.max(90, Math.min(170, 0.2 * Math.min(w, h))) * num(p, "size", 1),
      scratch: new Float32Array(LOBES * 2),
      mutedRgb: pal.rgb.muted, accentRgb: pal.rgb.accent,
      w, h,
    };
    // Pre-roll: slot 0 near peak so the first (and reduced-motion) frame
    // shows one blot.
    spawnBloom(s, s.blooms[0], 0.35);
    s.blooms[0].fam = 0;
    return s as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as InkState;
    const { ctx, palette } = d;
    const dt = Math.min(0.1, d.dt);
    const cadMul = lerp(1.5, 0.6, num(d.params, "cadence", 0.5));
    if (!d.reducedMotion) {
      s.nextSpawnIn -= dt;
      if (s.nextSpawnIn <= 0) {
        const free = s.blooms.find((b) => !b.active);
        if (free) {
          spawnBloom(s, free, 0);
          s.nextSpawnIn = lerp(8, 15, hash01(++s.rng)) * cadMul;
        }
        // else hold at zero: spawn the moment a slot frees.
      }
    }
    const strength = num(d.params, "strength", 0.6);
    for (const b of s.blooms) {
      if (!b.active) continue;
      if (!d.reducedMotion) {
        b.age += dt;
        if (b.age >= b.life) { b.active = false; continue; }
      }
      const u = b.age / b.life;
      const env = smooth(0, 0.18, u) * (1 - smooth(0.35, 1, u));
      if (env <= 0) continue;
      const r = b.r0 + b.growth * b.age;
      for (let i = 0; i < LOBES; i++) {
        const m = b.base[i] + b.wobAmp[i] * Math.sin(b.wobOmega[i] * b.age + b.wobPhase[i]);
        s.scratch[i * 2] = b.cx + COS8[i] * r * m;
        s.scratch[i * 2 + 1] = b.cy + SIN8[i] * r * m;
      }
      const fam = b.fam === 1 ? mixRgb(palette.rgb.accent, palette.rgb.bg, 0.15) : mixRgb(palette.rgb.muted, palette.rgb.bg, 0.2);
      const rgb: [number, number, number] = [fam[0] | 0, fam[1] | 0, fam[2] | 0];
      const grad = ctx.createRadialGradient(b.cx, b.cy, 0, b.cx, b.cy, 1.2 * r);
      grad.addColorStop(0, rgbaStr(rgb, 1));
      grad.addColorStop(0.5, rgbaStr(rgb, 0.5));
      grad.addColorStop(0.95, rgbaStr(rgb, 0));
      ctx.globalAlpha = Math.min(0.3, 0.28 * d.intensity * 2.2 * strength) * env;
      ctx.fillStyle = grad;
      ctx.beginPath();
      // Smooth closed blob: midpoint quadratics through the 8 lobe points.
      const mx = (s.scratch[14] + s.scratch[0]) / 2, my = (s.scratch[15] + s.scratch[1]) / 2;
      ctx.moveTo(mx, my);
      for (let i = 0; i < LOBES; i++) {
        const nxt = (i + 1) % LOBES;
        ctx.quadraticCurveTo(
          s.scratch[i * 2], s.scratch[i * 2 + 1],
          (s.scratch[i * 2] + s.scratch[nxt * 2]) / 2, (s.scratch[i * 2 + 1] + s.scratch[nxt * 2 + 1]) / 2,
        );
      }
      ctx.closePath();
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  },
};
