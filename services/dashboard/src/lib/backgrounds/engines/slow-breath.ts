import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const str = (p: EngineParams, k: string, d: string) => (typeof p[k] === "string" ? (p[k] as string) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const TAU = Math.PI * 2;

/* ============================ slow-breath ============================ */
// One full-screen radial wash that inhales and exhales in luminance; nothing
// translates except a ~1 px/s ease of the focal point. The gradient color
// interpolates continuously with the breath, so this is the one engine that
// builds its (single) gradient per drawn frame instead of baking in init();
// it self-clears and draws only every 3rd tick, keeping the average cost far
// below the budget. Colors are premixed opaque - no globalAlpha layering.
interface BreathState {
  tick: number;
  fx: number; fy: number; // focal anchor (css px)
  driftR: number; driftT: number; driftP: number;
  maxR: number;
  w: number; h: number;
}
export const slowBreath: BackgroundEngine = {
  key: "slow-breath",
  name: "Slow Breath",
  blurb: "A single full-screen wash that gently inhales and exhales. Pure restraint.",
  selfClears: true,
  paramSchema: [
    { name: "period", type: "number", min: 25, max: 35, step: 1, default: 30, label: "Breath period" },
    { name: "depth", type: "number", min: 0.2, max: 1, step: 0.05, default: 0.7, label: "Breath depth" },
    { name: "accentPeak", type: "number", min: 0, max: 1, step: 0.05, default: 0.7, label: "Accent at peak" },
    { name: "drift", type: "number", min: 0, max: 1, step: 0.05, default: 0.6, label: "Focal drift" },
    { name: "focus", type: "enum", options: ["top-left", "top-right", "bottom-left", "bottom-right", "center"], default: "top-left", label: "Focus" },
  ],
  init(w, h, p) {
    const focus = str(p, "focus", "top-left");
    const fx = focus === "center" ? w / 2 : w * (focus.includes("left") ? 0.25 : 0.75);
    const fy = focus === "center" ? h / 2 : h * (focus.includes("top") ? 0.25 : 0.75);
    // Radius reaches the farthest corner so the wash always covers the canvas.
    const cornerX = fx < w / 2 ? w : 0;
    const cornerY = fy < h / 2 ? h : 0;
    const maxR = Math.hypot(cornerX - fx, cornerY - fy) || 1;
    const period = num(p, "period", 30);
    return {
      tick: 0,
      fx, fy, maxR, w, h,
      driftR: lerp(0, 14, num(p, "drift", 0.6)),
      driftT: period * 2, // one focal loop per two breath cycles
      driftP: TAU * 0.31, // phase-offset from the breath
    } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as BreathState;
    // Change per frame is imperceptible; paint every 3rd tick. Absolute-time
    // math means skipping can never accumulate drift. Reduced motion always
    // paints (the manager stops after one frame).
    s.tick = (s.tick + 1) % 3;
    if (s.tick !== 1 && !d.reducedMotion) return;

    const { ctx, palette } = d;
    const period = num(d.params, "period", 30);
    const breath = 0.5 + 0.5 * Math.sin((TAU * d.t) / period);
    // Calibrated so the default intensity (0.4) peaks around a 0.05 inner
    // mix - visible breathing rather than an imperceptible wash - with hard
    // ceilings (0.09 / 0.05) the intensity slider cannot exceed. The wash
    // keeps a 30% floor at full exhale so the design never reads as "off".
    const depth = num(d.params, "depth", 0.7);
    const innerMix = Math.min(0.09, 0.18 * depth * d.intensity) * (0.3 + 0.7 * breath);
    const peak = Math.max(0, (breath - 0.7) / 0.3);
    const accentMix = Math.min(0.05, 0.12 * num(d.params, "accentPeak", 0.7) * d.intensity) * peak;

    let inner = mixRgb(palette.rgb.bg, palette.rgb.muted, innerMix);
    if (accentMix > 0) inner = mixRgb(inner, palette.rgb.accent, accentMix);

    const ox = Math.cos((TAU * d.t) / s.driftT + s.driftP) * s.driftR;
    const oy = Math.sin((TAU * d.t) / s.driftT + s.driftP) * s.driftR;
    const grad = ctx.createRadialGradient(s.fx + ox, s.fy + oy, 0, s.fx + ox, s.fy + oy, s.maxR);
    grad.addColorStop(0, rgbaStr([inner[0] | 0, inner[1] | 0, inner[2] | 0], 1));
    grad.addColorStop(1, rgbaStr(palette.rgb.bg, 1));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, s.w, s.h);
  },
};
