import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { fsin, fcos, hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const TAU = Math.PI * 2;
const POINTS = 5;
const SEG_SAMPLES = 16;
const SAMPLES = 4 * SEG_SAMPLES + 1; // 65 spine points
const FEATHER = [1.0, 0.82, 0.64, 0.46, 0.28, 0.12];

/* ============================ ribbon-flag ============================ */
// One wide aurora ribbon spans the screen and undulates in place as its five
// Catmull-Rom control points slowly orbit with staggered phases - no net
// travel. Canvas 2D cannot gradient-feather along a curved edge, so the soft
// cross-section is six concentric strokes of the same polyline at shrinking
// widths and low alpha, colored by one cached vertical gradient.
interface RibbonState {
  baseX: Float32Array; baseY: Float32Array;
  orbR: Float32Array; orbT: Float32Array; orbP: Float32Array;
  sx: Float32Array; sy: Float32Array; // 65-sample spine scratch
  px: Float32Array; py: Float32Array; // 7 control points incl. phantoms
  grad: CanvasGradient;
  w0: number; w: number; h: number;
}
export const ribbonFlag: BackgroundEngine = {
  key: "ribbon-flag",
  name: "Ribbon Flag",
  blurb: "A wide aurora ribbon undulating in place, feathered soft at both edges.",
  paramSchema: [
    { name: "height", type: "number", min: 0.25, max: 0.65, step: 0.05, default: 0.42, label: "Height" },
    { name: "width", type: "number", min: 0.5, max: 1.5, step: 0.05, default: 1, label: "Ribbon width" },
    { name: "sway", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Sway" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Speed" },
  ],
  init(w, h, p, pal) {
    const w0 = Math.max(36, Math.min(80, 0.07 * h)) * num(p, "width", 1);
    const xm = Math.max(0.12 * w, 1.3 * w0 + 14);
    const centerY = num(p, "height", 0.42) * h;
    const xs = [-xm, 0.22 * w, 0.5 * w, 0.78 * w, w + xm];
    const baseX = new Float32Array(POINTS), baseY = new Float32Array(POINTS);
    const orbR = new Float32Array(POINTS), orbT = new Float32Array(POINTS), orbP = new Float32Array(POINTS);
    const swayMul = lerp(0.5, 1.6, num(p, "sway", 0.5));
    const speedMul = lerp(0.6, 1.5, num(p, "speed", 0.5));
    let minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < POINTS; i++) {
      baseX[i] = xs[i];
      baseY[i] = centerY + (hash01(i + 71) - 0.5) * 0.1 * h;
      minY = Math.min(minY, baseY[i]); maxY = Math.max(maxY, baseY[i]);
      orbR[i] = lerp(8, 12, hash01(i + 89)) * swayMul;
      orbT[i] = lerp(20, 30, hash01(i + 107)) / speedMul;
      orbP[i] = 1.9 * i + (hash01(i + 127) - 0.5) * 0.8;
    }
    // Vertical gradient across the ribbon band: accent top -> muted bottom.
    const pad = 12 + 1.15 * w0;
    const scratch = document.createElement("canvas").getContext("2d")!;
    const grad = scratch.createLinearGradient(0, minY - pad, 0, maxY + pad);
    const top = mixRgb(pal.rgb.accent, pal.rgb.bg, 0.25);
    const bottom = mixRgb(pal.rgb.muted, pal.rgb.bg, 0.25);
    grad.addColorStop(0, rgbaStr([top[0] | 0, top[1] | 0, top[2] | 0], 1));
    grad.addColorStop(1, rgbaStr([bottom[0] | 0, bottom[1] | 0, bottom[2] | 0], 1));
    return {
      baseX, baseY, orbR, orbT, orbP,
      sx: new Float32Array(SAMPLES), sy: new Float32Array(SAMPLES),
      px: new Float32Array(POINTS + 2), py: new Float32Array(POINTS + 2),
      grad, w0, w, h,
    } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as RibbonState;
    const { ctx } = d;
    // Control points on their orbits (phantoms reflected at both ends).
    for (let i = 0; i < POINTS; i++) {
      const a = (TAU * d.t) / s.orbT[i] + s.orbP[i];
      s.px[i + 1] = s.baseX[i] + fcos(a) * s.orbR[i];
      s.py[i + 1] = s.baseY[i] + fsin(a) * s.orbR[i];
    }
    s.px[0] = 2 * s.px[1] - s.px[2]; s.py[0] = 2 * s.py[1] - s.py[2];
    s.px[POINTS + 1] = 2 * s.px[POINTS] - s.px[POINTS - 1];
    s.py[POINTS + 1] = 2 * s.py[POINTS] - s.py[POINTS - 1];
    // Catmull-Rom spine into scratch.
    let out = 0;
    for (let seg = 0; seg < POINTS - 1; seg++) {
      const x0 = s.px[seg], x1 = s.px[seg + 1], x2 = s.px[seg + 2], x3 = s.px[seg + 3];
      const y0 = s.py[seg], y1 = s.py[seg + 1], y2 = s.py[seg + 2], y3 = s.py[seg + 3];
      const last = seg === POINTS - 2 ? SEG_SAMPLES + 1 : SEG_SAMPLES;
      for (let k = 0; k < last; k++) {
        const u = k / SEG_SAMPLES, u2 = u * u, u3 = u2 * u;
        s.sx[out] = 0.5 * (2 * x1 + (-x0 + x2) * u + (2 * x0 - 5 * x1 + 4 * x2 - x3) * u2 + (-x0 + 3 * x1 - 3 * x2 + x3) * u3);
        s.sy[out] = 0.5 * (2 * y1 + (-y0 + y2) * u + (2 * y0 - 5 * y1 + 4 * y2 - y3) * u2 + (-y0 + 3 * y1 - 3 * y2 + y3) * u3);
        out++;
      }
    }
    const width = s.w0 * (1 + 0.12 * fsin((TAU * d.t) / 47));
    ctx.strokeStyle = s.grad;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.globalAlpha = Math.min(0.16, 0.25 * d.intensity);
    for (const f of FEATHER) {
      ctx.lineWidth = 2 * width * f;
      ctx.beginPath();
      ctx.moveTo(s.sx[0], s.sy[0]);
      for (let k = 1; k < SAMPLES; k++) ctx.lineTo(s.sx[k], s.sy[k]);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  },
};
