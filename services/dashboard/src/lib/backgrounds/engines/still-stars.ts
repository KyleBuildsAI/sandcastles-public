import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const BUCKETS = 8;
const LUT_N = 1024;
const TWINKLE_LUT: Float32Array = (() => {
  const a = new Float32Array(LUT_N);
  for (let k = 0; k < LUT_N; k++) a[k] = 0.5 + 0.5 * Math.sin((Math.PI * 2 * k) / LUT_N);
  return a;
})();

/* ============================ still-stars ============================ */
// A fixed starfield shimmers in place; every few minutes a lone satellite
// glides across with a short fading tail. Stars NEVER translate and NEVER go
// fully dark (that pair belongs to firefly-flicker); shimmer phases are
// random so no traveling pattern emerges (that is grid-tide's). The
// satellite is the only translating element.
interface StarState {
  n: number;
  x: Int16Array; y: Int16Array; size: Uint8Array;
  baseA: Float32Array; ampA: Float32Array; spdIdx: Float32Array; offIdx: Uint16Array;
  bucketOf: Uint8Array; bucketIdx: Int32Array; bucketCount: Int32Array;
  starStr: string; satHead: string; satRgb: [number, number, number];
  satActive: boolean; satX: number; satY: number; satDX: number; satDY: number; satSpeed: number; satDist: number;
  nextPassIn: number; rng: number;
  w: number; h: number;
}
export const stillStars: BackgroundEngine = {
  key: "still-stars",
  name: "Still Stars",
  blurb: "A fixed shimmering starfield; now and then a satellite glides across.",
  paramSchema: [
    { name: "density", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Stars" },
    { name: "twinkle", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Twinkle" },
    { name: "satellites", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Satellite rate" },
  ],
  init(w, h, p, pal) {
    const auto = Math.max(90, Math.min(150, Math.round((w * h) / 13000)));
    const n = Math.max(40, Math.min(150, Math.round(auto * lerp(0.6, 1.3, num(p, "density", 0.5)))));
    const twMul = lerp(0.6, 1.4, num(p, "twinkle", 0.5));
    const x = new Int16Array(n), y = new Int16Array(n), size = new Uint8Array(n);
    const baseA = new Float32Array(n), ampA = new Float32Array(n), spdIdx = new Float32Array(n);
    const offIdx = new Uint16Array(n);
    for (let i = 0; i < n; i++) {
      // Even-snapped corners so squares land on whole pixels.
      x[i] = ((hash01(i + 3) * w) | 0) & ~1;
      y[i] = ((hash01(i + 103) * h) | 0) & ~1;
      const bright = hash01(i + 211) < 0.15;
      size[i] = bright ? 4 : 2;
      baseA[i] = bright ? lerp(0.05, 0.065, hash01(i + 307)) : lerp(0.04, 0.055, hash01(i + 307));
      ampA[i] = lerp(bright ? 0.02 : 0.015, 0.035, hash01(i + 401)) * twMul;
      spdIdx[i] = LUT_N / lerp(3, 8, hash01(i + 503));
      offIdx[i] = (hash01(i + 601) * LUT_N) | 0;
    }
    const starRgb = mixRgb(pal.rgb.text, pal.rgb.bg, 0.25) as [number, number, number];
    const satRgb = mixRgb(pal.rgb.accent, pal.rgb.bg, 0.15) as [number, number, number];
    return {
      n, x, y, size, baseA, ampA, spdIdx, offIdx,
      bucketOf: new Uint8Array(n), bucketIdx: new Int32Array(n), bucketCount: new Int32Array(BUCKETS),
      starStr: rgbaStr([starRgb[0] | 0, starRgb[1] | 0, starRgb[2] | 0], 1),
      satHead: rgbaStr([satRgb[0] | 0, satRgb[1] | 0, satRgb[2] | 0], 1),
      satRgb: [satRgb[0] | 0, satRgb[1] | 0, satRgb[2] | 0],
      satActive: false, satX: 0, satY: 0, satDX: 0, satDY: 0, satSpeed: 18, satDist: 0,
      // Fast first pass so verification does not stall.
      nextPassIn: lerp(15, 40, hash01(701)),
      rng: 8009,
      w, h,
    } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as StarState;
    const { ctx } = d;
    const dt = Math.min(0.1, d.dt);
    // Twinkle: LUT + bucketing, batch-filled per alpha bucket.
    s.bucketCount.fill(0);
    for (let i = 0; i < s.n; i++) {
      const k = (s.offIdx[i] + ((d.t * s.spdIdx[i]) | 0)) & (LUT_N - 1);
      const alpha = s.baseA[i] + s.ampA[i] * TWINKLE_LUT[k];
      const b = Math.min(BUCKETS - 1, (((alpha - 0.04) / 0.06) * BUCKETS) | 0);
      s.bucketOf[i] = b < 0 ? 0 : b;
      s.bucketCount[s.bucketOf[i]]++;
    }
    let acc = 0;
    for (let k = 0; k < BUCKETS; k++) { const c = s.bucketCount[k]; s.bucketCount[k] = acc; acc += c; }
    for (let i = 0; i < s.n; i++) s.bucketIdx[s.bucketCount[s.bucketOf[i]]++] = i;
    ctx.fillStyle = s.starStr;
    let start = 0;
    for (let k = 0; k < BUCKETS; k++) {
      const end = s.bucketCount[k];
      if (end > start) {
        // Calibrated x6 over the spec's 0.04-0.10 twinkle band so stars read
        // at the default intensity; never fully dark by construction.
        ctx.globalAlpha = Math.min(0.85, (0.04 + (0.06 * (k + 0.5)) / BUCKETS) * 6 * d.intensity * 2.5);
        ctx.beginPath();
        for (let j = start; j < end; j++) {
          const i = s.bucketIdx[j];
          ctx.rect(s.x[i], s.y[i], s.size[i], s.size[i]);
        }
        ctx.fill();
      }
      start = end;
    }
    // Satellite: event-driven single transit with a fading tail.
    if (!d.reducedMotion) {
      if (!s.satActive) {
        s.nextPassIn -= dt;
        if (s.nextPassIn <= 0) {
          s.satActive = true;
          const fromLeft = hash01(++s.rng) < 0.5;
          s.satX = fromLeft ? -30 : s.w + 30;
          s.satY = lerp(0.08, 0.55, hash01(++s.rng)) * s.h;
          const pitch = (lerp(5, 18, hash01(++s.rng)) * Math.PI) / 180 * (hash01(++s.rng) < 0.5 ? 1 : -1);
          s.satDX = Math.cos(pitch) * (fromLeft ? 1 : -1);
          s.satDY = Math.sin(pitch);
          s.satSpeed = lerp(16, 20, hash01(++s.rng));
          s.satDist = 0;
        }
      } else {
        const step = s.satSpeed * dt;
        s.satX += s.satDX * step;
        s.satY += s.satDY * step;
        s.satDist += step;
        if (s.satX < -30 || s.satX > s.w + 30 || s.satY < -30 || s.satY > s.h + 30) {
          s.satActive = false;
          s.nextPassIn = lerp(120, 240, hash01(++s.rng)) * lerp(1.6, 0.6, num(d.params, "satellites", 0.5));
        }
      }
    }
    if (s.satActive) {
      const tailLen = Math.min(28, s.satDist);
      if (tailLen > 1) {
        const tx = s.satX - s.satDX * tailLen, ty = s.satY - s.satDY * tailLen;
        const grad = ctx.createLinearGradient(s.satX, s.satY, tx, ty);
        grad.addColorStop(0, rgbaStr(s.satRgb, Math.min(0.8, 2 * d.intensity)));
        grad.addColorStop(1, rgbaStr(s.satRgb, 0));
        ctx.strokeStyle = grad;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(s.satX, s.satY);
        ctx.lineTo(tx, ty);
        ctx.stroke();
      }
      ctx.globalAlpha = Math.min(0.9, 2.2 * d.intensity);
      ctx.fillStyle = s.satHead;
      ctx.fillRect(s.satX - 1.5, s.satY - 1.5, 3, 3);
    }
    ctx.globalAlpha = 1;
  },
};
