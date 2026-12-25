import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { bakeStrip, fsin } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const str = (p: EngineParams, k: string, d: string) => (typeof p[k] === "string" ? (p[k] as string) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/* ============================ grid-pulse ============================ */
interface GridState { grid: HTMLCanvasElement; stripH: HTMLCanvasElement; stripV: HTMLCanvasElement; w: number; h: number; }
export const gridPulse: BackgroundEngine = {
  key: "grid-pulse",
  name: "Grid Pulse",
  blurb: "A faint blueprint grid with ripples of light scanning across it.",
  paramSchema: [
    { name: "cell", type: "number", min: 16, max: 96, step: 4, default: 40, label: "Cell size" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.35, label: "Pulse speed" },
    { name: "pulseCount", type: "number", min: 1, max: 3, step: 1, default: 1, label: "Pulses" },
    { name: "axis", type: "enum", options: ["horizontal", "vertical", "both", "diagonal"], default: "horizontal", label: "Axis" },
    { name: "lineWeight", type: "number", min: 0.5, max: 1.5, step: 0.05, default: 0.75, label: "Line weight" },
  ],
  init(w, h, p, pal) {
    const cell = Math.round(num(p, "cell", 40));
    const lw = num(p, "lineWeight", 0.75);
    const axis = str(p, "axis", "horizontal");
    const grid = document.createElement("canvas"); grid.width = w; grid.height = h;
    const gg = grid.getContext("2d")!;
    gg.strokeStyle = rgbaStr(pal.rgb.muted, 0.5); gg.lineWidth = lw;
    gg.beginPath();
    if (axis !== "vertical") for (let y = 0; y <= h; y += cell) { gg.moveTo(0, y + 0.5); gg.lineTo(w, y + 0.5); }
    if (axis !== "horizontal") for (let x = 0; x <= w; x += cell) { gg.moveTo(x + 0.5, 0); gg.lineTo(x + 0.5, h); }
    gg.stroke();
    // major lines every 5 cells
    gg.strokeStyle = rgbaStr(mixRgb(pal.rgb.muted, pal.rgb.accent, 0.3), 0.4);
    gg.lineWidth = lw; gg.beginPath();
    if (axis !== "vertical") for (let y = 0; y <= h; y += cell * 5) { gg.moveTo(0, y + 0.5); gg.lineTo(w, y + 0.5); }
    if (axis !== "horizontal") for (let x = 0; x <= w; x += cell * 5) { gg.moveTo(x + 0.5, 0); gg.lineTo(x + 0.5, h); }
    gg.stroke();
    return {
      grid, w, h,
      stripH: bakeStrip(Math.max(80, Math.round(w * 0.35)), h, pal.rgb.accent, 0.5, false),
      stripV: bakeStrip(w, Math.max(80, Math.round(h * 0.35)), pal.rgb.accent, 0.5, true),
    } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as GridState;
    const { ctx } = d;
    ctx.globalAlpha = d.intensity; ctx.drawImage(s.grid, 0, 0); ctx.globalAlpha = 1;
    if (d.reducedMotion) return;
    const axis = str(d.params, "axis", "horizontal");
    const count = Math.round(num(d.params, "pulseCount", 1));
    const sp = num(d.params, "speed", 0.35);
    const add = !d.palette.isLight;
    ctx.globalCompositeOperation = add ? "lighter" : "source-over";
    ctx.globalAlpha = d.intensity * (add ? 0.6 : 0.4);
    const useV = axis === "vertical";
    const strip = useV ? s.stripV : s.stripH;
    for (let i = 0; i < count; i++) {
      const phase = (d.t * (0.05 + sp * 0.12) + i / count) % 1;
      if (useV) ctx.drawImage(strip, 0, phase * (s.h + strip.height) - strip.height);
      else ctx.drawImage(strip, phase * (s.w + strip.width) - strip.width, 0);
    }
    ctx.globalCompositeOperation = "source-over"; ctx.globalAlpha = 1;
  },
};

/* ============================ sand-strata ============================ */
interface StrataState { w: number; h: number; cols: [number, number, number][]; }
export const sandStrata: BackgroundEngine = {
  key: "sand-strata",
  name: "Sand Strata",
  blurb: "Slowly rippling horizontal dunes, like sedimentary layers. A nod to the name.",
  paramSchema: [
    { name: "layers", type: "number", min: 3, max: 8, step: 1, default: 5, label: "Layers" },
    { name: "amplitude", type: "number", min: 0, max: 1, step: 0.05, default: 0.4, label: "Dune height" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.25, label: "Ripple speed" },
    { name: "scale", type: "number", min: 0.3, max: 1, step: 0.05, default: 0.5, label: "Wavelength" },
    { name: "accentSeam", type: "number", min: 0, max: 1, step: 0.05, default: 0.2, label: "Accent seam" },
  ],
  init(w, h, p, pal) {
    const layers = Math.round(num(p, "layers", 5));
    const cols: [number, number, number][] = [];
    for (let i = 0; i < layers; i++) {
      const t = i / Math.max(1, layers - 1);
      cols.push(mixRgb(pal.rgb.surface, pal.rgb.elevated, t));
    }
    return { w, h, cols } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as StrataState;
    const { ctx, palette } = d;
    const layers = Math.round(num(d.params, "layers", 5));
    const amp = num(d.params, "amplitude", 0.4) * (s.h / layers) * 0.9;
    const freq = lerp(1, 3.5, num(d.params, "scale", 0.5));
    const t = d.t * (0.3 + num(d.params, "speed", 0.25));
    const accentSeam = num(d.params, "accentSeam", 0.2);
    const step = 18;
    // back-to-front
    for (let i = layers - 1; i >= 0; i--) {
      const baseY = (i / layers) * s.h;
      const ph = i * 1.7;
      ctx.beginPath();
      ctx.moveTo(0, s.h);
      ctx.lineTo(0, baseY);
      for (let x = 0; x <= s.w; x += step) {
        const u = x / s.w;
        const yy = baseY + (fsin(u * freq * 6.28 + t + ph) + 0.5 * fsin(u * freq * 11.3 - t * 0.7 + ph)) * amp;
        ctx.lineTo(x, yy);
      }
      ctx.lineTo(s.w, s.h);
      ctx.closePath();
      ctx.fillStyle = rgbaStr(s.cols[i % s.cols.length], 0.5 * d.intensity + 0.1);
      ctx.fill();
      // accent seam on one upper layer
      if (accentSeam > 0 && i === 1) {
        ctx.beginPath();
        for (let x = 0; x <= s.w; x += step) {
          const u = x / s.w;
          const yy = baseY + (fsin(u * freq * 6.28 + t + ph) + 0.5 * fsin(u * freq * 11.3 - t * 0.7 + ph)) * amp;
          if (x === 0) ctx.moveTo(x, yy); else ctx.lineTo(x, yy);
        }
        ctx.strokeStyle = rgbaStr(palette.rgb.accent, accentSeam * 0.6 * d.intensity + 0.05);
        ctx.lineWidth = 1.2; ctx.stroke();
      }
    }
  },
};
