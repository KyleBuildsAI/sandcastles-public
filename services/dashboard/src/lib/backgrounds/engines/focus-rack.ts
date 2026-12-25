import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { makeCanvas, fsin, hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const TAU = Math.PI * 2;
const BUCKETS = 8;
const SPRITE = 192;
const RACK_W = 0.55;
const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/* ============================ focus-rack ============================ */
// Big out-of-focus light discs hang nearly still at fixed depths while one
// invisible lens racks focus through them: near the focus plane a disc
// shrinks, sharpens, and brightens, then swells soft and dim again. There
// are NO per-disc oscillators - the stagger emerges purely from depth
// ordering under one global focus parameter, which is what makes it a rack.
// Sprites come from a 16-entry atlas (2 families x 8 softness buckets) baked
// once per palette into a module cache so resize re-inits reuse it.
interface RackState {
  n: number;
  ax: Float32Array; ay: Float32Array; depth: Float32Array; radius: Float32Array; fam: Uint8Array;
  amp: Float32Array; tx: Float32Array; ty: Float32Array; p1: Float32Array; p2: Float32Array;
  rackT: number; phase0: number; lighter: boolean;
  w: number; h: number;
}

let atlasCache: { key: string; main: HTMLCanvasElement[]; muted: HTMLCanvasElement[] } | null = null;

function bakeSprite(halo: [number, number, number] | null, core: [number, number, number], hold: number): HTMLCanvasElement {
  const c = makeCanvas(SPRITE, SPRITE);
  const g = c.getContext("2d")!;
  const mid = SPRITE / 2;
  if (halo) {
    const hg = g.createRadialGradient(mid, mid, 0, mid, mid, 94);
    hg.addColorStop(0, rgbaStr(halo, 0.6));
    hg.addColorStop(Math.min(0.99, hold), rgbaStr(halo, 0.6));
    hg.addColorStop(1, rgbaStr(halo, 0));
    g.fillStyle = hg;
    g.fillRect(0, 0, SPRITE, SPRITE);
    const cg = g.createRadialGradient(mid, mid, 0, mid, mid, 52);
    cg.addColorStop(0, rgbaStr(core, 1));
    cg.addColorStop(Math.min(0.99, hold), rgbaStr(core, 1));
    cg.addColorStop(1, rgbaStr(core, 0));
    g.fillStyle = cg;
    g.fillRect(0, 0, SPRITE, SPRITE);
  } else {
    const mg = g.createRadialGradient(mid, mid, 0, mid, mid, 94);
    mg.addColorStop(0, rgbaStr(core, 1));
    mg.addColorStop(Math.min(0.99, hold), rgbaStr(core, 1));
    mg.addColorStop(1, rgbaStr(core, 0));
    g.fillStyle = mg;
    g.fillRect(0, 0, SPRITE, SPRITE);
  }
  return c;
}

function getAtlas(bg: [number, number, number], accent: [number, number, number], muted: [number, number, number]) {
  const key = `${bg.join(",")};${accent.join(",")};${muted.join(",")}`;
  if (!atlasCache || atlasCache.key !== key) {
    const halo = mixRgb(accent, bg, 0.35) as [number, number, number];
    const core = mixRgb(accent, bg, 0.1) as [number, number, number];
    const mut = mixRgb(muted, bg, 0.25) as [number, number, number];
    const main: HTMLCanvasElement[] = [];
    const mutedArr: HTMLCanvasElement[] = [];
    for (let k = 0; k < BUCKETS; k++) {
      const hold = 0.25 + (0.45 * k) / (BUCKETS - 1);
      main.push(bakeSprite(halo, core, hold));
      mutedArr.push(bakeSprite(null, mut, hold));
    }
    atlasCache = { key, main, muted: mutedArr };
  }
  return atlasCache;
}

export const focusRack: BackgroundEngine = {
  key: "focus-rack",
  name: "Focus Rack",
  blurb: "Out-of-focus light discs sharpening one by one as an invisible lens racks by.",
  paramSchema: [
    { name: "discs", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Discs" },
    { name: "size", type: "number", min: 0.7, max: 1.3, step: 0.05, default: 1, label: "Disc size" },
    { name: "brightness", type: "number", min: 0, max: 1, step: 0.05, default: 0.6, label: "Brightness" },
  ],
  init(w, h, p, pal) {
    getAtlas(pal.rgb.bg, pal.rgb.accent, pal.rgb.muted);
    const auto = Math.max(6, Math.min(12, Math.round((w * h) / 180000)));
    const n = Math.max(4, Math.min(12, Math.round(auto * lerp(0.7, 1.3, num(p, "discs", 0.5)))));
    const rscale = Math.max(0.7, Math.min(1.2, Math.min(w, h) / 900)) * num(p, "size", 1);
    const ax = new Float32Array(n), ay = new Float32Array(n), depth = new Float32Array(n), radius = new Float32Array(n);
    const fam = new Uint8Array(n), amp = new Float32Array(n), tx = new Float32Array(n), ty = new Float32Array(n);
    const p1 = new Float32Array(n), p2 = new Float32Array(n);
    // Depths spread across [0.05, 0.95], then shuffled so screen neighbors
    // are not depth neighbors.
    const depths: number[] = [];
    for (let i = 0; i < n; i++) {
      depths.push(Math.max(0.05, Math.min(0.95, (i + 0.5) / n + (hash01(i + 419) - 0.5) * (0.8 / n))));
    }
    for (let i = depths.length - 1; i > 0; i--) {
      const j = (hash01(i + 541) * (i + 1)) | 0;
      const tmp = depths[i]; depths[i] = depths[j]; depths[j] = tmp;
    }
    let rng = 1201;
    for (let i = 0; i < n; i++) {
      radius[i] = lerp(90, 160, hash01(i + 613)) * rscale;
      depth[i] = depths[i];
      fam[i] = i % 3 === 2 ? 1 : 0;
      // Dart throwing: keep the candidate maximizing its min separation.
      let bestX = 0, bestY = 0, bestScore = -Infinity;
      for (let c = 0; c < 40; c++) {
        const cx = hash01(++rng) * w, cy = hash01(++rng) * h;
        let minScore = Infinity;
        for (let j = 0; j < i; j++) {
          const need = 0.55 * (radius[i] + radius[j]) + 48;
          const dist = Math.sqrt((cx - ax[j]) ** 2 + (cy - ay[j]) ** 2);
          minScore = Math.min(minScore, dist - need);
        }
        if (minScore > bestScore) { bestScore = minScore; bestX = cx; bestY = cy; }
        if (i === 0 || minScore >= 0) { bestX = cx; bestY = cy; break; }
      }
      ax[i] = bestX; ay[i] = bestY;
      amp[i] = lerp(12, 20, hash01(i + 719));
      const v = lerp(0.8, 1.5, hash01(i + 823));
      tx[i] = (TAU * amp[i]) / v;
      ty[i] = 1.27 * tx[i];
      p1[i] = hash01(i + 911) * TAU;
      p2[i] = hash01(i + 1013) * TAU;
    }
    // Rack period from the edge-speed bound (peak ~9.5 px/s on the largest
    // disc), floored at 45s. Do not retune without redoing that math.
    const maxR = 160 * rscale;
    const rackT = Math.max(45, (0.35 * maxR * (1.5 / RACK_W) * Math.PI) / 9.5);
    const lum = (0.2126 * pal.rgb.bg[0] + 0.7152 * pal.rgb.bg[1] + 0.0722 * pal.rgb.bg[2]) / 255;
    return {
      n, ax, ay, depth, radius, fam, amp, tx, ty, p1, p2,
      rackT, phase0: hash01(1117) * TAU,
      lighter: lum < 0.35,
      w, h,
    } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as RackState;
    const { ctx, palette } = d;
    const atlas = getAtlas(palette.rgb.bg, palette.rgb.accent, palette.rgb.muted);
    const focus = 0.5 + 0.5 * Math.sin((TAU * d.t) / s.rackT + s.phase0);
    const bright = num(d.params, "brightness", 0.6);
    if (s.lighter) ctx.globalCompositeOperation = "lighter";
    for (let i = 0; i < s.n; i++) {
      const prox = 1 - smooth(0, RACK_W, Math.abs(focus - s.depth[i]));
      const r = s.radius[i] * (1 - 0.35 * prox);
      const bucket = Math.round(prox * (BUCKETS - 1));
      const x = s.ax[i] + fsin((TAU * d.t) / s.tx[i] + s.p1[i]) * s.amp[i];
      const y = s.ay[i] + fsin((TAU * d.t) / s.ty[i] + s.p2[i]) * s.amp[i];
      ctx.globalAlpha = Math.min(0.22, (0.11 + 0.06 * prox) * d.intensity * 2.2 * bright);
      const sprite = s.fam[i] === 1 ? atlas.muted[bucket] : atlas.main[bucket];
      ctx.drawImage(sprite, x - r, y - r, 2 * r, 2 * r);
    }
    ctx.globalAlpha = 1;
    if (s.lighter) ctx.globalCompositeOperation = "source-over";
  },
};
