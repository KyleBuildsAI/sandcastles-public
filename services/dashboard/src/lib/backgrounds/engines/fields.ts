import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { bakeDisc, fsin, hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const str = (p: EngineParams, k: string, d: string) => (typeof p[k] === "string" ? (p[k] as string) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

function buf(w: number, h: number) {
  const c = document.createElement("canvas");
  c.width = Math.max(8, Math.round(w)); c.height = Math.max(8, Math.round(h));
  return { c, g: c.getContext("2d")! };
}

/* ============================ aurora-veil ============================ */
interface AuroraState { c: HTMLCanvasElement; g: CanvasRenderingContext2D; bw: number; bh: number; cols: [number, number, number][]; w: number; h: number; }
export const auroraVeil: BackgroundEngine = {
  key: "aurora-veil",
  name: "Aurora Veil",
  blurb: "Slow curtains of soft light swelling across the screen, like a muted aurora.",
  paramSchema: [
    { name: "bands", type: "number", min: 2, max: 6, step: 1, default: 4, label: "Bands" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.3, label: "Speed" },
    { name: "scale", type: "number", min: 0.3, max: 1, step: 0.05, default: 0.6, label: "Width" },
    { name: "orientation", type: "enum", options: ["vertical", "horizontal", "diagonal"], default: "vertical", label: "Orientation" },
    { name: "colorMix", type: "number", min: 0, max: 1, step: 0.05, default: 0.4, label: "Accent mix" },
  ],
  init(w, h, p, pal) {
    const { c, g } = buf(110, 64);
    const mix = num(p, "colorMix", 0.4);
    const cols: [number, number, number][] = [
      mixRgb(pal.rgb.accent, pal.rgb.elevated, 1 - mix),
      pal.rgb.elevated,
      mixRgb(pal.rgb.surface, pal.rgb.accent, mix * 0.5),
      mixRgb(pal.rgb.accent, pal.rgb.bg, 0.3),
    ];
    return { c, g, bw: c.width, bh: c.height, cols, w, h } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as AuroraState;
    const { g, bw, bh } = s;
    const bands = Math.round(num(d.params, "bands", 4));
    const width = lerp(0.5, 0.16, num(d.params, "scale", 0.6)); // band half-width as fraction
    const orient = str(d.params, "orientation", "vertical");
    const add = !d.palette.isLight;
    g.globalCompositeOperation = "source-over";
    g.fillStyle = d.palette.bg; g.fillRect(0, 0, bw, bh);
    g.globalCompositeOperation = add ? "lighter" : "source-over";
    const horizontal = orient === "horizontal";
    const span = horizontal ? bh : bw;
    for (let b = 0; b < bands; b++) {
      const col = s.cols[b % s.cols.length];
      const phase = d.t * (0.15 + num(d.params, "speed", 0.3) * 0.5) + b * 1.7;
      const center = (0.5 + 0.4 * fsin(phase)) * span;
      const hw = width * span;
      for (let x = 0; x < span; x++) {
        let dist = Math.abs(x - center) / hw;
        if (orient === "diagonal") dist = Math.abs(x - center - (x / span) * span * 0.15) / hw;
        if (dist > 1) continue;
        const a = (1 - dist) * (1 - dist) * 0.5;
        g.fillStyle = rgbaStr(col, add ? a * 0.7 : a);
        if (horizontal) g.fillRect(0, x, bw, 1); else g.fillRect(x, 0, 1, bh);
      }
    }
    g.globalCompositeOperation = "source-over";
    d.ctx.globalAlpha = d.intensity * (add ? 1 : 0.85);
    d.ctx.drawImage(s.c, 0, 0, s.w, s.h);
    d.ctx.globalAlpha = 1;
  },
};

/* ============================ plasma-mist ============================ */
interface PlasmaState { c: HTMLCanvasElement; g: CanvasRenderingContext2D; bw: number; bh: number; n: number; bx: Float32Array; by: Float32Array; bvx: Float32Array; bvy: Float32Array; sprites: HTMLCanvasElement[]; w: number; h: number; }
export const plasmaMist: BackgroundEngine = {
  key: "plasma-mist",
  name: "Plasma Mist",
  blurb: "Soft cloudy plasma roiling with barely-there color - the AI-theme showpiece.",
  paramSchema: [
    { name: "blobs", type: "number", min: 3, max: 9, step: 1, default: 6, label: "Blobs" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.3, label: "Drift" },
    { name: "scale", type: "number", min: 0.5, max: 2, step: 0.1, default: 1, label: "Blob size" },
    { name: "colorMix", type: "number", min: 0, max: 1, step: 0.05, default: 0.4, label: "Accent ratio" },
    { name: "softness", type: "number", min: 0, max: 1, step: 0.05, default: 0.6, label: "Softness" },
  ],
  init(w, h, p, pal) {
    const soft = num(p, "softness", 0.6);
    const bwBuf = Math.round(lerp(140, 64, soft));
    const { c, g } = buf(bwBuf, Math.round(bwBuf * (h / w || 0.56)));
    const n = Math.round(num(p, "blobs", 6));
    const scale = num(p, "scale", 1);
    const r = Math.max(14, c.width * 0.4 * scale);
    const accent = pal.rgb.accent, elevated = pal.rgb.elevated;
    const sprites = [bakeDisc(r * 2, accent, 0.5), bakeDisc(r * 2, elevated, 0.45)];
    const bx = new Float32Array(n), by = new Float32Array(n), bvx = new Float32Array(n), bvy = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      bx[i] = hash01(i) * c.width; by[i] = hash01(i + 5) * c.height;
      const a = hash01(i + 11) * Math.PI * 2; bvx[i] = Math.cos(a); bvy[i] = Math.sin(a);
    }
    return { c, g, bw: c.width, bh: c.height, n, bx, by, bvx, bvy, sprites, w, h } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as PlasmaState;
    const { g } = s;
    const add = !d.palette.isLight;
    g.globalCompositeOperation = "source-over";
    g.fillStyle = mixRgb(d.palette.rgb.bg, d.palette.rgb.surface, 0.3).length ? rgbaStr(mixRgb(d.palette.rgb.bg, d.palette.rgb.surface, 0.3), 1) : d.palette.bg;
    g.fillRect(0, 0, s.bw, s.bh);
    g.globalCompositeOperation = add ? "lighter" : "multiply";
    const sp = num(d.params, "speed", 0.3) * 12 * d.dt;
    const mix = num(d.params, "colorMix", 0.4);
    for (let i = 0; i < s.n; i++) {
      s.bx[i] += s.bvx[i] * sp; s.by[i] += s.bvy[i] * sp;
      if (s.bx[i] < -s.bw * 0.3) s.bx[i] = s.bw * 1.3; if (s.bx[i] > s.bw * 1.3) s.bx[i] = -s.bw * 0.3;
      if (s.by[i] < -s.bh * 0.3) s.by[i] = s.bh * 1.3; if (s.by[i] > s.bh * 1.3) s.by[i] = -s.bh * 0.3;
      const sprite = hash01(i + 3) < mix ? s.sprites[0] : s.sprites[1];
      g.globalAlpha = 0.6;
      g.drawImage(sprite, (s.bx[i] - sprite.width / 2) | 0, (s.by[i] - sprite.height / 2) | 0);
    }
    g.globalAlpha = 1; g.globalCompositeOperation = "source-over";
    d.ctx.globalAlpha = d.intensity;
    d.ctx.drawImage(s.c, 0, 0, s.w, s.h);
    d.ctx.globalAlpha = 1;
  },
};

/* ============================ breathing-gradient ============================ */
interface BreatheState { bright: HTMLCanvasElement; dim: HTMLCanvasElement; w: number; h: number; shape: string; }
export const breathingGradient: BackgroundEngine = {
  key: "breathing-gradient",
  name: "Breathing Gradient",
  blurb: "An almost-static wash that slowly brightens and dims, like ambient room light.",
  paramSchema: [
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.3, label: "Breathe rate" },
    { name: "contrast", type: "number", min: 0, max: 1, step: 0.05, default: 0.4, label: "Depth" },
    { name: "shape", type: "enum", options: ["radial", "linear", "corner"], default: "radial", label: "Shape" },
    { name: "wander", type: "number", min: 0, max: 1, step: 0.05, default: 0.3, label: "Center drift" },
    { name: "accentTint", type: "number", min: 0, max: 0.25, step: 0.02, default: 0.1, label: "Accent tint" },
  ],
  init(w, h, p, pal) {
    const shape = str(p, "shape", "radial");
    const contrast = Math.min(0.45, num(p, "contrast", 0.4)); // subtlety cap
    const accentTint = num(p, "accentTint", 0.1);
    const inner = mixRgb(mixRgb(pal.rgb.bg, pal.rgb.surface, 0.5 + contrast), pal.rgb.accent, accentTint);
    function bake(level: number) {
      const { c, g } = buf(96, Math.round(96 * (h / w || 0.56)));
      let grad: CanvasGradient;
      if (shape === "linear") grad = g.createLinearGradient(0, 0, 0, c.height);
      else if (shape === "corner") grad = g.createRadialGradient(0, 0, 0, 0, 0, c.width);
      else grad = g.createRadialGradient(c.width / 2, c.height / 2, 0, c.width / 2, c.height / 2, c.width * 0.7);
      grad.addColorStop(0, rgbaStr(inner, level));
      grad.addColorStop(1, rgbaStr(pal.rgb.bg, 0));
      g.fillStyle = grad; g.fillRect(0, 0, c.width, c.height);
      return c;
    }
    return { bright: bake(0.9), dim: bake(0.35), w, h, shape } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as BreatheState;
    const breathe = 0.5 + 0.5 * fsin(d.t * (0.15 + num(d.params, "speed", 0.3) * 0.35));
    const wander = num(d.params, "wander", 0.3);
    const ox = fsin(d.t * 0.1) * wander * s.w * 0.12;
    const oy = fsin(d.t * 0.13 + 1) * wander * s.h * 0.12;
    d.ctx.globalAlpha = d.intensity * 0.9; d.ctx.drawImage(s.dim, ox, oy, s.w, s.h);
    d.ctx.globalAlpha = d.intensity * 0.9 * breathe; d.ctx.drawImage(s.bright, ox, oy, s.w, s.h);
    d.ctx.globalAlpha = 1;
  },
};

/* ============================ contour-flow ============================ */
interface ContourState { cw: number; ch: number; field: Float32Array; w: number; h: number; }
export const contourFlow: BackgroundEngine = {
  key: "contour-flow",
  name: "Contour Flow",
  blurb: "Slowly morphing topographic contour lines, like a living elevation map.",
  paramSchema: [
    { name: "levels", type: "number", min: 2, max: 6, step: 1, default: 4, label: "Lines" },
    { name: "scale", type: "number", min: 0.3, max: 1, step: 0.05, default: 0.5, label: "Spacing" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.3, label: "Speed" },
    { name: "warp", type: "number", min: 0, max: 1, step: 0.05, default: 0.4, label: "Turbulence" },
    { name: "accentLevel", type: "number", min: 0, max: 5, step: 1, default: 1, label: "Accent line" },
  ],
  init(w, h, _p, _pal) {
    const cw = 48, ch = Math.max(16, Math.round(48 * (h / w || 0.56)));
    return { cw, ch, field: new Float32Array(cw * ch), w, h } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as ContourState;
    const { ctx, palette } = d;
    const { cw, ch, field } = s;
    const sx = s.w / (cw - 1), sy = s.h / (ch - 1);
    const freq = lerp(1.5, 5, num(d.params, "scale", 0.5));
    const warp = num(d.params, "warp", 0.4);
    const t = d.t * (0.4 + num(d.params, "speed", 0.3));
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      const u = x / cw, v = y / ch;
      field[y * cw + x] = fsin(u * freq * 6.28 + t) + fsin(v * freq * 5.13 - t * 0.8) + warp * fsin((u + v) * freq * 4.2 + t * 1.3);
    }
    const levels = Math.round(num(d.params, "levels", 4));
    const accentLevel = Math.min(levels - 1, Math.round(num(d.params, "accentLevel", 1)));
    for (let li = 0; li < levels; li++) {
      const L = lerp(-1.6, 1.6, (li + 0.5) / levels);
      const path = new Path2D();
      for (let y = 0; y < ch - 1; y++) for (let x = 0; x < cw - 1; x++) {
        const tl = field[y * cw + x], tr = field[y * cw + x + 1], br = field[(y + 1) * cw + x + 1], bl = field[(y + 1) * cw + x];
        const c = (tl > L ? 8 : 0) | (tr > L ? 4 : 0) | (br > L ? 2 : 0) | (bl > L ? 1 : 0);
        if (c === 0 || c === 15) continue;
        const x0 = x * sx, y0 = y * sy;
        const ix = (a: number, b: number) => (L - a) / (b - a || 1e-6);
        const top: [number, number] = [x0 + ix(tl, tr) * sx, y0];
        const right: [number, number] = [x0 + sx, y0 + ix(tr, br) * sy];
        const bot: [number, number] = [x0 + ix(bl, br) * sx, y0 + sy];
        const left: [number, number] = [x0, y0 + ix(tl, bl) * sy];
        const seg = (a: [number, number], b: [number, number]) => { path.moveTo(a[0], a[1]); path.lineTo(b[0], b[1]); };
        switch (c) {
          case 1: case 14: seg(left, bot); break;
          case 2: case 13: seg(bot, right); break;
          case 3: case 12: seg(left, right); break;
          case 4: case 11: seg(top, right); break;
          case 6: case 9: seg(top, bot); break;
          case 7: case 8: seg(top, left); break;
          case 5: seg(top, right); seg(left, bot); break;
          case 10: seg(top, left); seg(bot, right); break;
        }
      }
      const isAcc = li === accentLevel;
      ctx.strokeStyle = rgbaStr(isAcc ? palette.rgb.accent : palette.rgb.muted, (isAcc ? 0.5 : 0.22) * d.intensity * 1.4);
      ctx.lineWidth = isAcc ? 1.1 : 0.8;
      ctx.stroke(path);
    }
  },
};
