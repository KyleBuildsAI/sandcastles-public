import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { makeCanvas, hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const SIZE = 512;

/* ============================ fog-pan ============================ */
// Two pre-baked tiles of tileable low-frequency value noise drift as fog
// banks: a fine layer panning upper-right, a coarse layer counter-drifting
// beneath at an irrational-ish 1.618 scale so the repeats never align. All
// texture cost is paid at bake time; a frame is three fills. The baked tiles
// and their patterns live in a module cache keyed by palette + params -
// deliberately NOT in engine state - so a resize re-init reuses them (the
// bake costs tens of ms on slow CPUs) and the manager's canvas disposal
// cannot zero them.
interface FogState {
  finePat: CanvasPattern; coarsePat: CanvasPattern;
  speedMul: number; hazeMul: number;
  w: number; h: number;
}

let tileCache: { key: string; finePat: CanvasPattern; coarsePat: CanvasPattern } | null = null;

const quintic = (t: number) => t * t * t * (t * (t * 6 - 15) + 10);

/** Tileable 1-octave value noise sampled at (x, y) on a c-cell lattice. */
function valueNoise(x: number, y: number, cells: number, lat: Float32Array): number {
  const u = (x / SIZE) * cells, v = (y / SIZE) * cells;
  const i0 = Math.floor(u) % cells, j0 = Math.floor(v) % cells;
  const i1 = (i0 + 1) % cells, j1 = (j0 + 1) % cells;
  const fx = quintic(u - Math.floor(u)), fy = quintic(v - Math.floor(v));
  const a = lat[j0 * cells + i0], b = lat[j0 * cells + i1];
  const c = lat[j1 * cells + i0], d = lat[j1 * cells + i1];
  return lerp(lerp(a, b, fx), lerp(c, d, fx), fy);
}

function bakeTile(c1: number, w1: number, c2: number, w2: number, seed: number, rgbA: [number, number, number], rgbB: [number, number, number], patchLo: number): HTMLCanvasElement {
  const lat1 = new Float32Array(c1 * c1);
  const lat2 = new Float32Array(c2 * c2);
  for (let i = 0; i < lat1.length; i++) lat1[i] = hash01(seed + i);
  for (let i = 0; i < lat2.length; i++) lat2[i] = hash01(seed + 9001 + i);
  const canvas = makeCanvas(SIZE, SIZE);
  const g = canvas.getContext("2d")!;
  const img = g.createImageData(SIZE, SIZE);
  const data = img.data;
  let idx = 0;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const n = w1 * valueNoise(x, y, c1, lat1) + w2 * valueNoise(x, y, c2, lat2);
      // smoothstep(patchLo, 0.8, n): low regions clamp to zero -> patchy banks
      const t = Math.max(0, Math.min(1, (n - patchLo) / (0.8 - patchLo)));
      const shaped = t * t * (3 - 2 * t);
      const m = 0.14 * shaped;
      data[idx++] = (rgbA[0] + (rgbB[0] - rgbA[0]) * m) | 0;
      data[idx++] = (rgbA[1] + (rgbB[1] - rgbA[1]) * m) | 0;
      data[idx++] = (rgbA[2] + (rgbB[2] - rgbA[2]) * m) | 0;
      data[idx++] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return canvas;
}

export const fogPan: BackgroundEngine = {
  key: "fog-pan",
  name: "Fog Pan",
  blurb: "Two counter-drifting banks of soft patchy fog, fine over coarse.",
  paramSchema: [
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Drift speed" },
    { name: "haze", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Haze" },
    { name: "patchiness", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Patchiness" },
  ],
  init(w, h, p, pal) {
    const patchLo = lerp(0.25, 0.45, num(p, "patchiness", 0.5));
    const key = `${pal.rgb.bg.join(",")};${pal.rgb.muted.join(",")};${patchLo.toFixed(3)}`;
    if (!tileCache || tileCache.key !== key) {
      const fine = bakeTile(5, 0.65, 10, 0.35, 17, pal.rgb.bg, pal.rgb.muted, patchLo);
      const coarse = bakeTile(3, 0.7, 6, 0.3, 7919, pal.rgb.bg, pal.rgb.muted, patchLo);
      // Patterns snapshot their source; always recreate after a rebake.
      tileCache = {
        key,
        finePat: fine.getContext("2d")!.createPattern(fine, "repeat")!,
        coarsePat: coarse.getContext("2d")!.createPattern(coarse, "repeat")!,
      };
    }
    return {
      finePat: tileCache.finePat, coarsePat: tileCache.coarsePat,
      speedMul: lerp(0.5, 1.5, num(p, "speed", 0.5)),
      hazeMul: lerp(0.7, 1.3, num(p, "haze", 0.5)),
      w, h,
    } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as FogState;
    const { ctx } = d;
    const t = d.t * s.speedMul;
    // layer, scale, velocity (px/s), alpha
    const layers: [CanvasPattern, number, number, number, number][] = FOG_LAYERS;
    layers[0][0] = s.coarsePat;
    layers[1][0] = s.finePat;
    for (const [pat, scale, vx, vy, baseA] of layers) {
      const repeat = SIZE * scale;
      const ox = (((vx * t) % repeat) + repeat) % repeat;
      const oy = (((vy * t) % repeat) + repeat) % repeat;
      ctx.save();
      ctx.globalAlpha = Math.min(0.75, baseA * s.hazeMul * 2.2 * d.intensity);
      ctx.scale(scale, scale);
      ctx.translate(ox / scale, oy / scale);
      ctx.fillStyle = pat;
      ctx.fillRect(-ox / scale, -oy / scale, s.w / scale, s.h / scale);
      ctx.restore();
    }
  },
};

// Reused per frame (pattern slot is rewritten from state each draw).
const FOG_LAYERS: [CanvasPattern, number, number, number, number][] = [
  [null as unknown as CanvasPattern, 1.618, -0.766 * 2.5, 0.643 * 2.5, 0.35],
  [null as unknown as CanvasPattern, 1, 0.866 * 6, -0.5 * 6, 0.45],
];
