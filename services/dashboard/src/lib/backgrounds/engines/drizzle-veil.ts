import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const TAU = Math.PI * 2;
const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/* ============================ drizzle-veil ============================ */
// Ultra-sparse thin streaks slide down at a slight shared lean - drizzle on
// glass behind the UI. Constant-direction linear descent with a fade
// envelope that is zero at both ends of the fall, so spawn and respawn are
// invisible by construction. Nothing ever lands or accumulates (that is
// sandfall's mechanic); streaks materialize mid-fall and dissolve well
// above the bottom.
interface DrizzleState {
  n: number;
  x: Float32Array; y: Float32Array; dirX: Float32Array; dirY: Float32Array;
  speed: Float32Array; dist: Float32Array; fallD: Float32Array; len: Float32Array; fam: Uint8Array;
  side: number; windPhase: number; rng: number;
  mutedStr: string; accentStr: string;
  w: number; h: number;
}

function respawn(s: DrizzleState, i: number, t: number, preRoll: number): void {
  const windDeg = s.side * (8 + 1.2 * Math.sin((TAU * t) / 75 + s.windPhase)) + lerp(-1.2, 1.2, hash01(++s.rng));
  const theta = (windDeg * Math.PI) / 180;
  s.dirX[i] = Math.sin(theta);
  s.dirY[i] = Math.cos(theta);
  s.speed[i] = lerp(14, 20, hash01(++s.rng));
  s.len[i] = lerp(10, 18, hash01(++s.rng));
  s.fam[i] = hash01(++s.rng) < 0.12 ? 1 : 0;
  s.fallD[i] = lerp(0.3, 0.45, hash01(++s.rng)) * s.h;
  let y0 = lerp(0.04, 0.5, hash01(++s.rng)) * s.h;
  y0 = Math.min(y0, 0.92 * s.h - s.fallD[i]);
  const x0 = lerp(-60, s.w + 60, hash01(++s.rng));
  const u = preRoll * hash01(++s.rng);
  s.dist[i] = u * s.fallD[i];
  s.x[i] = x0 + s.dirX[i] * s.dist[i];
  s.y[i] = y0 + s.dirY[i] * s.dist[i];
}

export const drizzleVeil: BackgroundEngine = {
  key: "drizzle-veil",
  name: "Drizzle Veil",
  blurb: "Sparse faint streaks sliding down at a gentle shared lean, never landing.",
  paramSchema: [
    { name: "density", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Streaks" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Fall speed" },
    { name: "presence", type: "number", min: 0, max: 1, step: 0.05, default: 0.6, label: "Presence" },
  ],
  init(w, h, p, pal) {
    const auto = Math.max(18, Math.min(30, Math.round((w * h) / 55000)));
    const n = Math.max(8, Math.min(30, Math.round(auto * lerp(0.6, 1.3, num(p, "density", 0.5)))));
    const mutedRgb = mixRgb(pal.rgb.muted, pal.rgb.bg, 0.2) as [number, number, number];
    const accentRgb = mixRgb(pal.rgb.accent, pal.rgb.bg, 0.15) as [number, number, number];
    const s: DrizzleState = {
      n,
      x: new Float32Array(n), y: new Float32Array(n), dirX: new Float32Array(n), dirY: new Float32Array(n),
      speed: new Float32Array(n), dist: new Float32Array(n), fallD: new Float32Array(n), len: new Float32Array(n),
      fam: new Uint8Array(n),
      side: hash01(41) < 0.5 ? -1 : 1,
      windPhase: hash01(59) * TAU,
      rng: 6007,
      mutedStr: rgbaStr(mutedRgb, 1), accentStr: rgbaStr(accentRgb, 1),
      w, h,
    };
    // Pre-roll positions mid-fall so the first (and reduced-motion) frame
    // shows varied streaks at varied envelope alphas.
    for (let i = 0; i < n; i++) respawn(s, i, 0, 1);
    return s as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as DrizzleState;
    const { ctx } = d;
    const dt = Math.min(0.1, d.dt) * lerp(0.6, 1.4, num(d.params, "speed", 0.5));
    const presence = num(d.params, "presence", 0.6);
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    for (let i = 0; i < s.n; i++) {
      if (!d.reducedMotion) {
        const step = s.speed[i] * dt;
        s.x[i] += s.dirX[i] * step;
        s.y[i] += s.dirY[i] * step;
        s.dist[i] += step;
        if (s.dist[i] >= s.fallD[i]) respawn(s, i, d.t, 0);
      }
      const u = s.dist[i] / s.fallD[i];
      const env = smooth(0, 0.22, u) * (1 - smooth(0.72, 1, u));
      if (env <= 0.02) continue;
      ctx.globalAlpha = Math.min(0.6, 0.55 * d.intensity * 2.2 * presence) * env;
      ctx.strokeStyle = s.fam[i] === 1 ? s.accentStr : s.mutedStr;
      ctx.beginPath();
      ctx.moveTo(s.x[i], s.y[i]);
      ctx.lineTo(s.x[i] - s.dirX[i] * s.len[i], s.y[i] - s.dirY[i] * s.len[i]);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  },
};
