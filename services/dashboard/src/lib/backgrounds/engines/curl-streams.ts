import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { makeCanvas, hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const TAU = Math.PI * 2;
const OCTAVES = 3;
const FIELD_PERIOD = 90; // s; time enters the field only via sin/cos of theta

/* ============================ curl-streams ============================ */
// Comet wisps ride a divergence-free analytic curl-noise flow, leaving short
// fading trails on a dedicated offscreen layer. The trail layer decays with
// destination-out (NOT a translucent bg fill on the main canvas, which stalls
// under 8-bit rounding and leaves permanent ghost paths); the main pass just
// blits it. The field is exactly periodic at 90s so there is never a reset.
interface CurlState {
  n: number;
  x: Float32Array; y: Float32Array; px: Float32Array; py: Float32Array;
  dirX: Float32Array; dirY: Float32Array; spd: Float32Array; accent: Uint8Array; ageLeft: Float32Array;
  fxA: Float32Array; fyA: Float32Array; amp: Float32Array; cA: Float32Array; dA: Float32Array; pA: Float32Array; qA: Float32Array;
  trail: HTMLCanvasElement; tctx: CanvasRenderingContext2D;
  mutedStr: string; accentStr: string;
  decay: number; w: number; h: number;
}

function fieldDir(s: CurlState, ix: number, sxT: Float32Array, cyT: Float32Array): boolean {
  let vx = 0, vy = 0;
  const x = s.x[ix], y = s.y[ix];
  for (let k = 0; k < OCTAVES; k++) {
    const argX = s.fxA[k] * x + sxT[k];
    const argY = s.fyA[k] * y + cyT[k];
    const sinX = Math.sin(argX), cosX = Math.cos(argX);
    const sinY = Math.sin(argY), cosY = Math.cos(argY);
    vx += -s.amp[k] * s.fyA[k] * sinX * sinY;
    vy += -s.amp[k] * s.fxA[k] * cosX * cosY;
  }
  const m = Math.sqrt(vx * vx + vy * vy);
  if (m < 1e-4) return false; // rare saddle: keep previous direction
  s.dirX[ix] = vx / m;
  s.dirY[ix] = vy / m;
  return true;
}

function stepParticles(s: CurlState, t: number, dt: number, rngBase: number): void {
  const sxT = STEP_SX, cyT = STEP_CY;
  const theta = (TAU * t) / FIELD_PERIOD;
  for (let k = 0; k < OCTAVES; k++) {
    sxT[k] = s.cA[k] * Math.sin(theta + s.pA[k]);
    cyT[k] = s.dA[k] * Math.cos(theta + s.qA[k]);
  }
  for (let i = 0; i < s.n; i++) {
    s.px[i] = s.x[i]; s.py[i] = s.y[i];
    fieldDir(s, i, sxT, cyT);
    s.x[i] += s.dirX[i] * s.spd[i] * dt;
    s.y[i] += s.dirY[i] * s.spd[i] * dt;
    s.ageLeft[i] -= dt;
    const out = s.x[i] < -20 || s.x[i] > s.w + 20 || s.y[i] < -20 || s.y[i] > s.h + 20;
    if (out || s.ageLeft[i] <= 0) {
      s.x[i] = hash01(i * 7 + rngBase) * s.w;
      s.y[i] = hash01(i * 13 + rngBase + 1) * s.h;
      s.px[i] = s.x[i]; s.py[i] = s.y[i]; // no teleport streak this frame
      s.ageLeft[i] = lerp(15, 30, hash01(i * 17 + rngBase + 2));
    }
  }
}
const STEP_SX = new Float32Array(OCTAVES);
const STEP_CY = new Float32Array(OCTAVES);

function strokeSegments(s: CurlState): void {
  const g = s.tctx;
  g.globalCompositeOperation = "destination-out";
  g.fillStyle = `rgba(0,0,0,${s.decay})`;
  g.fillRect(0, 0, s.w, s.h);
  g.globalCompositeOperation = "source-over";
  g.lineWidth = 2;
  g.lineCap = "round";
  for (let bucket = 0; bucket < 2; bucket++) {
    g.strokeStyle = bucket === 0 ? s.mutedStr : s.accentStr;
    g.beginPath();
    for (let i = 0; i < s.n; i++) {
      if (s.accent[i] !== bucket) continue;
      g.moveTo(s.px[i], s.py[i]);
      g.lineTo(s.x[i], s.y[i]);
    }
    g.stroke();
  }
}

export const curlStreams: BackgroundEngine = {
  key: "curl-streams",
  name: "Curl Streams",
  blurb: "Comet wisps riding a slow divergence-free wind, trailing soft fading lines.",
  paramSchema: [
    { name: "density", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Wisps" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Wind speed" },
    { name: "trail", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Trail length" },
    { name: "accentFraction", type: "number", min: 0, max: 0.3, step: 0.02, default: 0.15, label: "Accent wisps" },
  ],
  init(w, h, p, pal) {
    const n = Math.min(90, Math.round(lerp(40, 90, num(p, "density", 0.5))));
    const spMul = lerp(0.6, 1.2, num(p, "speed", 0.5));
    const accF = num(p, "accentFraction", 0.15);
    const s: CurlState = {
      n, w, h,
      x: new Float32Array(n), y: new Float32Array(n), px: new Float32Array(n), py: new Float32Array(n),
      dirX: new Float32Array(n), dirY: new Float32Array(n), spd: new Float32Array(n),
      accent: new Uint8Array(n), ageLeft: new Float32Array(n),
      fxA: new Float32Array(OCTAVES), fyA: new Float32Array(OCTAVES), amp: new Float32Array(OCTAVES),
      cA: new Float32Array(OCTAVES), dA: new Float32Array(OCTAVES), pA: new Float32Array(OCTAVES), qA: new Float32Array(OCTAVES),
      // Half-resolution trail layer: quarters the decay-fill and blit cost,
      // and the upscale softens the wisps for free.
      trail: makeCanvas(w / 2, h / 2), tctx: null as unknown as CanvasRenderingContext2D,
      mutedStr: rgbaStr(mixRgb(pal.rgb.muted, pal.rgb.bg, 0.15) as [number, number, number], 0.6),
      accentStr: rgbaStr(pal.rgb.accent, 0.65),
      // At 10-18 px/s a wisp needs seconds of persistence for a visible
      // comet tail: default ~0.02/frame leaves a ~25px tail.
      decay: lerp(0.05, 0.008, num(p, "trail", 0.5)),
    };
    s.tctx = s.trail.getContext("2d")!;
    s.tctx.setTransform(0.5, 0, 0, 0.5, 0, 0); // draw in CSS px onto the half-res layer
    const ampW = [1, 0.6, 0.35];
    for (let k = 0; k < OCTAVES; k++) {
      s.fxA[k] = TAU / lerp(400, 900, hash01(k * 3 + 31));
      s.fyA[k] = TAU / lerp(400, 900, hash01(k * 3 + 47));
      s.amp[k] = ampW[k];
      s.cA[k] = lerp(1, 3, hash01(k * 3 + 61));
      s.dA[k] = lerp(1, 3, hash01(k * 3 + 79));
      s.pA[k] = hash01(k * 3 + 101) * TAU;
      s.qA[k] = hash01(k * 3 + 131) * TAU;
    }
    for (let i = 0; i < n; i++) {
      s.x[i] = hash01(i) * w; s.y[i] = hash01(i + 3001) * h;
      s.px[i] = s.x[i]; s.py[i] = s.y[i];
      const a = hash01(i + 4001) * TAU;
      s.dirX[i] = Math.cos(a); s.dirY[i] = Math.sin(a);
      s.spd[i] = lerp(10, 18, hash01(i + 5003)) * spMul;
      s.accent[i] = hash01(i + 6007) < accF ? 1 : 0;
      s.ageLeft[i] = lerp(15, 30, hash01(i + 7013));
    }
    // Pre-warm: 150 sim steps onto the trail layer so the first presented
    // frame (and the reduced-motion static frame) shows developed wisps.
    for (let step = 0; step < 150; step++) {
      stepParticles(s, (step - 150) / 60, 1 / 60, step * 251);
      strokeSegments(s);
    }
    return s as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as CurlState;
    if (!d.reducedMotion) {
      stepParticles(s, d.t, Math.min(0.1, d.dt), (d.t * 997) | 0);
      strokeSegments(s);
    }
    d.ctx.globalAlpha = Math.min(1, 1.15 * d.intensity);
    d.ctx.drawImage(s.trail, 0, 0, s.w, s.h);
    d.ctx.globalAlpha = 1;
  },
};
