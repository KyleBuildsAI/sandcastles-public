import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { makeCanvas, hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const MARGIN = 56;
const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/* ============================ firefly-flicker ============================ */
// Pinpricks meander on random-walk paths and blink with asynchronous
// rise-and-fade envelopes, fully dark between blinks. The defining pair is
// translation + discrete blink events (distinct from a fixed shimmering
// starfield). One baked glow+core sprite; strong premixes because a tiny
// element at low alpha needs them to survive compositing.
interface FireflyState {
  n: number;
  x: Float32Array; y: Float32Array; heading: Float32Array; speed: Float32Array; drawR: Float32Array;
  blink: Uint8Array; phaseT: Float32Array; phaseDur: Float32Array; attackFrac: Float32Array; peakA: Float32Array;
  sprite: HTMLCanvasElement;
  rng: number;
  w: number; h: number;
}
export const fireflyFlicker: BackgroundEngine = {
  key: "firefly-flicker",
  name: "Firefly Flicker",
  blurb: "Meandering pinpricks that blink softly - fast rise, slow fade, dark between.",
  paramSchema: [
    { name: "density", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Fireflies" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Wander speed" },
    { name: "glow", type: "number", min: 0.5, max: 1.5, step: 0.05, default: 1, label: "Glow size" },
  ],
  init(w, h, p, pal) {
    const auto = Math.max(24, Math.min(45, Math.round((w * h) / 46000)));
    const n = Math.max(12, Math.min(45, Math.round(auto * lerp(0.6, 1.3, num(p, "density", 0.5)))));
    const spMul = lerp(0.6, 1.4, num(p, "speed", 0.5));
    const glowMul = num(p, "glow", 1);
    const x = new Float32Array(n), y = new Float32Array(n), heading = new Float32Array(n);
    const speed = new Float32Array(n), drawR = new Float32Array(n);
    const blink = new Uint8Array(n), phaseT = new Float32Array(n), phaseDur = new Float32Array(n);
    const attackFrac = new Float32Array(n), peakA = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      x[i] = hash01(i + 11) * w;
      y[i] = hash01(i + 101) * h;
      heading[i] = hash01(i + 211) * Math.PI * 2;
      speed[i] = lerp(5, 9, hash01(i + 307)) * spMul;
      drawR[i] = lerp(14, 26, hash01(i + 401)) * glowMul;
      // Pre-roll: random state + random progress so the first frame (and the
      // reduced-motion static frame) already shows lit fireflies mid-blink.
      blink[i] = hash01(i + 503) < 0.45 ? 1 : 0;
      phaseDur[i] = blink[i] ? lerp(2, 6, hash01(i + 601)) : lerp(2, 8, hash01(i + 601));
      phaseT[i] = hash01(i + 709) * phaseDur[i];
      attackFrac[i] = lerp(0.25, 0.4, hash01(i + 809));
      peakA[i] = lerp(0.06, 0.1, hash01(i + 907));
    }
    // Sprite: soft accent glow + a near-solid bright core.
    const glowMix = mixRgb(pal.rgb.accent, pal.rgb.bg, 0.25) as [number, number, number];
    const coreMix = mixRgb(pal.rgb.text, pal.rgb.bg, 0.1) as [number, number, number];
    const sprite = makeCanvas(64, 64);
    const g = sprite.getContext("2d")!;
    const glow = g.createRadialGradient(32, 32, 0, 32, 32, 30);
    glow.addColorStop(0, rgbaStr(glowMix, 1));
    glow.addColorStop(0.45, rgbaStr(glowMix, 0.3));
    glow.addColorStop(1, rgbaStr(glowMix, 0));
    g.fillStyle = glow;
    g.fillRect(0, 0, 64, 64);
    const core = g.createRadialGradient(32, 32, 0, 32, 32, 5);
    core.addColorStop(0, rgbaStr(coreMix, 1));
    core.addColorStop(0.5, rgbaStr(coreMix, 1));
    core.addColorStop(1, rgbaStr(coreMix, 0));
    g.fillStyle = core;
    g.fillRect(0, 0, 64, 64);
    return { n, x, y, heading, speed, drawR, blink, phaseT, phaseDur, attackFrac, peakA, sprite, rng: 0, w, h } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as FireflyState;
    const { ctx } = d;
    const dt = Math.min(0.1, d.dt);
    const wrapW = s.w + 2 * MARGIN, wrapH = s.h + 2 * MARGIN;
    for (let i = 0; i < s.n; i++) {
      if (!d.reducedMotion) {
        // Uniform heading noise integrates into smooth meandering curves.
        s.heading[i] += (hash01(++s.rng + i * 31) * 2 - 1) * 2.2 * dt;
        s.x[i] += Math.cos(s.heading[i]) * s.speed[i] * dt;
        s.y[i] += Math.sin(s.heading[i]) * s.speed[i] * dt;
        if (s.x[i] < -MARGIN) s.x[i] += wrapW;
        if (s.x[i] > s.w + MARGIN) s.x[i] -= wrapW;
        if (s.y[i] < -MARGIN) s.y[i] += wrapH;
        if (s.y[i] > s.h + MARGIN) s.y[i] -= wrapH;
        s.phaseT[i] += dt;
        if (s.phaseT[i] >= s.phaseDur[i]) {
          s.phaseT[i] = 0;
          s.blink[i] = s.blink[i] ? 0 : 1;
          if (s.blink[i]) {
            s.phaseDur[i] = lerp(2, 6, hash01(++s.rng));
            s.attackFrac[i] = lerp(0.25, 0.4, hash01(++s.rng));
            s.peakA[i] = lerp(0.06, 0.1, hash01(++s.rng));
          } else {
            s.phaseDur[i] = lerp(2, 8, hash01(++s.rng));
          }
        }
      }
      if (!s.blink[i]) continue;
      const u = s.phaseT[i] / s.phaseDur[i];
      const aF = s.attackFrac[i];
      const env = u < aF ? smooth(0, aF, u) : 1 - smooth(aF, 1, u);
      if (env <= 0.004) continue;
      // Calibrated x4 over the spec's 0.06-0.10 peaks so a blink is clearly
      // visible at the default intensity; capped for the slider ceiling.
      ctx.globalAlpha = Math.min(0.85, s.peakA[i] * env * d.intensity * 10);
      const r = s.drawR[i];
      ctx.drawImage(s.sprite, s.x[i] - r, s.y[i] - r, 2 * r, 2 * r);
    }
    ctx.globalAlpha = 1;
  },
};
