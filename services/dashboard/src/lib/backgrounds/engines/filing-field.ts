import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { fsin, fcos, hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const TAU = Math.PI * 2;
const MAX_DASHES = 300;
const BUCKETS = 8;
const MAX_TURN = (15 * Math.PI) / 180; // rad/s clamp so a passing pole never snaps

/* ============================ filing-field ============================ */
// Short anchored dashes reorient like iron filings tracking an invisible
// magnetic pole wandering a closed Lissajous path. Nothing translates - the
// only motion is slow dash rotation. Dashes are bucketed by pole proximity
// into 8 precomputed colors and stroked once per bucket (8 strokes, not 250),
// with indices kept in preallocated arrays so frame() never allocates.
interface FilingState {
  n: number;
  ax: Float32Array; ay: Float32Array; len: Float32Array; angle: Float32Array;
  bucketOf: Uint8Array; bucketIdx: Int32Array; bucketCount: Int32Array;
  colors: string[]; alphas: Float32Array;
  cx: number; cy: number; ampX: number; ampY: number; tx: number; ty: number; px: number; py: number;
  reach: number; w: number; h: number;
}
export const filingField: BackgroundEngine = {
  key: "filing-field",
  name: "Filing Field",
  blurb: "Iron filings on a slow compass: anchored dashes turning toward a wandering pole.",
  paramSchema: [
    { name: "density", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Density" },
    { name: "length", type: "number", min: 0.5, max: 1.5, step: 0.05, default: 1, label: "Dash length" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Pole speed" },
    { name: "reach", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Pole reach" },
    { name: "highlight", type: "number", min: 0, max: 1, step: 0.05, default: 0.7, label: "Highlight" },
  ],
  init(w, h, p, pal) {
    // Square grid sized for ~150-300 dashes, hard-capped at 300.
    const target = lerp(150, MAX_DASHES, num(p, "density", 0.5));
    let spacing = Math.sqrt((w * h) / target);
    let cols = Math.max(1, Math.round(w / spacing));
    let rows = Math.max(1, Math.round(h / spacing));
    while (cols * rows > MAX_DASHES) {
      spacing *= 1.05;
      cols = Math.max(1, Math.round(w / spacing));
      rows = Math.max(1, Math.round(h / spacing));
    }
    const n = cols * rows;
    const lenMul = num(p, "length", 1);
    const ax = new Float32Array(n), ay = new Float32Array(n), len = new Float32Array(n), angle = new Float32Array(n);
    const minDim = Math.min(w, h);
    const ampX = minDim * lerp(0.3, 0.4, hash01(5));
    const ampY = minDim * lerp(0.3, 0.4, hash01(55));
    const v = lerp(6, 10, num(p, "speed", 0.5));
    const tx = (TAU * ampX) / v;
    const ty = (TAU * ampY) / (0.8 * v); // incommensurate periods: no visible repeat
    const px = hash01(211) * TAU, py = hash01(223) * TAU;
    const cx = w / 2, cy = h / 2;
    // Settled first frame: aim every dash at the pole's t=0 position.
    const pole0x = cx + fsin(px) * ampX, pole0y = cy + fsin(py) * ampY;
    for (let i = 0; i < n; i++) {
      const gx = (i % cols + 0.5) * (w / cols), gy = ((i / cols | 0) + 0.5) * (h / rows);
      ax[i] = gx + (hash01(i + 307) - 0.5) * 24;
      ay[i] = gy + (hash01(i + 401) - 0.5) * 24;
      len[i] = lerp(10, 16, hash01(i + 503)) * lenMul;
      angle[i] = Math.atan2(pole0y - ay[i], pole0x - ax[i]);
    }
    // 8 proximity buckets: color blends muted -> accent, alpha rises with it.
    // Colors are baked once here (init reruns on theme change); the bucket
    // alpha is applied through globalAlpha so live intensity changes keep
    // working without a re-bake.
    const base = mixRgb(pal.rgb.muted, pal.rgb.bg, 0.2);
    const colors: string[] = [];
    const alphas = new Float32Array(BUCKETS);
    const highlight = num(p, "highlight", 0.7);
    for (let k = 0; k < BUCKETS; k++) {
      const t = k / (BUCKETS - 1);
      const rgb = mixRgb(base, pal.rgb.accent, t * highlight);
      colors.push(rgbaStr([rgb[0] | 0, rgb[1] | 0, rgb[2] | 0], 1));
      alphas[k] = lerp(0.35, 0.8, t * highlight);
    }
    return {
      n, ax, ay, len, angle,
      bucketOf: new Uint8Array(n), bucketIdx: new Int32Array(n), bucketCount: new Int32Array(BUCKETS),
      colors, alphas,
      cx, cy, ampX, ampY, tx, ty, px, py,
      reach: minDim * lerp(0.25, 0.45, num(p, "reach", 0.5)),
      w, h,
    } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as FilingState;
    const { ctx } = d;
    const poleX = s.cx + fsin((TAU * d.t) / s.tx + s.px) * s.ampX;
    const poleY = s.cy + fsin((TAU * d.t) / s.ty + s.py) * s.ampY;
    const ease = 1 - Math.exp(-d.dt / 8); // tau = 8s
    const maxStep = MAX_TURN * d.dt;
    s.bucketCount.fill(0);
    for (let i = 0; i < s.n; i++) {
      const dx = poleX - s.ax[i], dy = poleY - s.ay[i];
      const targetAngle = Math.atan2(dy, dx);
      if (d.reducedMotion) {
        s.angle[i] = targetAngle; // settled static field
      } else {
        let delta = targetAngle - s.angle[i];
        while (delta > Math.PI) delta -= TAU;
        while (delta < -Math.PI) delta += TAU;
        let step = delta * ease;
        if (step > maxStep) step = maxStep;
        else if (step < -maxStep) step = -maxStep;
        s.angle[i] += step;
      }
      const prox = Math.max(0, Math.min(1, 1 - Math.sqrt(dx * dx + dy * dy) / s.reach));
      s.bucketOf[i] = Math.min(BUCKETS - 1, (prox * BUCKETS) | 0);
    }
    // Stable ordering of indices grouped by bucket, all in preallocated arrays.
    for (let i = 0; i < s.n; i++) s.bucketCount[s.bucketOf[i]]++;
    let acc = 0;
    for (let k = 0; k < BUCKETS; k++) { const c = s.bucketCount[k]; s.bucketCount[k] = acc; acc += c; }
    for (let i = 0; i < s.n; i++) s.bucketIdx[s.bucketCount[s.bucketOf[i]]++] = i;
    ctx.lineWidth = 1;
    let start = 0;
    for (let k = 0; k < BUCKETS; k++) {
      const end = s.bucketCount[k];
      if (end > start) {
        // ~0.3-0.7 at the default intensity. Must clamp: canvas silently
        // ignores out-of-range globalAlpha assignments, which would leave the
        // previous bucket's alpha in effect at high intensity.
        ctx.globalAlpha = Math.min(1, s.alphas[k] * d.intensity * 2.2);
        ctx.strokeStyle = s.colors[k];
        ctx.beginPath();
        for (let j = start; j < end; j++) {
          const i = s.bucketIdx[j];
          const hx = fcos(s.angle[i]) * s.len[i] * 0.5, hy = fsin(s.angle[i]) * s.len[i] * 0.5;
          ctx.moveTo(s.ax[i] - hx, s.ay[i] - hy);
          ctx.lineTo(s.ax[i] + hx, s.ay[i] + hy);
        }
        ctx.stroke();
      }
      start = end;
    }
    ctx.globalAlpha = 1;
  },
};
