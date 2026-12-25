import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { fsin, hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const TAU = Math.PI * 2;
const MAX_SEEDS = 24;
const MAX_WALLS = (MAX_SEEDS * (MAX_SEEDS - 1)) / 2;
const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/* ============================ voronoi-drift ============================ */
// Hair-thin Voronoi cell walls slowly reorganize as hidden seeds migrate on
// closed Lissajous orbits. Walls come from direct bisector clipping (each
// pair's perpendicular bisector clipped by every other seed's half-plane; no
// Delaunay, no library). Geometry recomputes every 3rd tick (<0.5px of seed
// motion) into preallocated arrays; every frame just strokes the cache. One
// cell at a time washes with accent through an idle/attack/hold/release
// state machine, its polygon built by Sutherland-Hodgman clipping.
interface VoronoiState {
  n: number;
  ax: Float32Array; ay: Float32Array; amp: Float32Array;
  tx: Float32Array; ty: Float32Array; ph1: Float32Array; ph2: Float32Array;
  sx: Float32Array; sy: Float32Array;
  segs: Float32Array; segCount: number;
  tick: number;
  wallStr: string; washStr: string;
  washCell: number; washPhase: number; washT: number; washDur: number; rng: number;
  polyA: Float32Array; polyB: Float32Array; poly: Float32Array; polyN: number;
  washAlpha: number;
  w: number; h: number;
}

function computeSeeds(s: VoronoiState, t: number): void {
  for (let i = 0; i < s.n; i++) {
    s.sx[i] = s.ax[i] + fsin((TAU * t) / s.tx[i] + s.ph1[i]) * s.amp[i];
    s.sy[i] = s.ay[i] + fsin((TAU * t) / s.ty[i] + s.ph2[i]) * s.amp[i];
  }
}

function computeWalls(s: VoronoiState): void {
  const span = s.w + s.h;
  let out = 0;
  for (let i = 0; i < s.n; i++) {
    const ix = s.sx[i], iy = s.sy[i];
    const ii = ix * ix + iy * iy;
    for (let j = i + 1; j < s.n; j++) {
      const jx = s.sx[j], jy = s.sy[j];
      const mx = (ix + jx) / 2, my = (iy + jy) / 2;
      let dx = -(jy - iy), dy = jx - ix;
      const dm = Math.sqrt(dx * dx + dy * dy);
      if (dm < 1e-6) continue;
      dx /= dm; dy /= dm;
      let lo = -span, hi = span;
      for (let k = 0; k < s.n && lo < hi; k++) {
        if (k === i || k === j) continue;
        const kx = s.sx[k], ky = s.sy[k];
        const ux = kx - ix, uy = ky - iy;
        const c = (kx * kx + ky * ky - ii) / 2;
        const a = dx * ux + dy * uy;
        const b = c - (mx * ux + my * uy);
        if (a > 1e-6) { const r = b / a; if (r < hi) hi = r; }
        else if (a < -1e-6) { const r = b / a; if (r > lo) lo = r; }
        else if (b < 0) { lo = hi; }
      }
      if (lo < hi) {
        s.segs[out++] = mx + lo * dx; s.segs[out++] = my + lo * dy;
        s.segs[out++] = mx + hi * dx; s.segs[out++] = my + hi * dy;
      }
    }
  }
  s.segCount = out / 4;
}

/** Sutherland-Hodgman: clip the canvas rect against every half-plane of the
 *  washed cell, ping-ponging between two preallocated vertex arrays. */
function computeWashPoly(s: VoronoiState): void {
  const wIdx = s.washCell;
  const wx = s.sx[wIdx], wy = s.sy[wIdx];
  const ww = wx * wx + wy * wy;
  let cur = s.polyA, nxt = s.polyB;
  cur[0] = 0; cur[1] = 0; cur[2] = s.w; cur[3] = 0; cur[4] = s.w; cur[5] = s.h; cur[6] = 0; cur[7] = s.h;
  let cn = 4;
  for (let k = 0; k < s.n && cn > 2; k++) {
    if (k === wIdx) continue;
    const ux = s.sx[k] - wx, uy = s.sy[k] - wy;
    const c = (s.sx[k] * s.sx[k] + s.sy[k] * s.sy[k] - ww) / 2;
    let on = 0;
    for (let v = 0; v < cn; v++) {
      const x1 = cur[v * 2], y1 = cur[v * 2 + 1];
      const v2 = (v + 1) % cn;
      const x2 = cur[v2 * 2], y2 = cur[v2 * 2 + 1];
      const in1 = x1 * ux + y1 * uy <= c;
      const in2 = x2 * ux + y2 * uy <= c;
      if (in1) { nxt[on * 2] = x1; nxt[on * 2 + 1] = y1; on++; }
      if (in1 !== in2 && on < 31) {
        const denom = (x2 - x1) * ux + (y2 - y1) * uy;
        const tt = denom !== 0 ? (c - (x1 * ux + y1 * uy)) / denom : 0;
        nxt[on * 2] = x1 + (x2 - x1) * tt; nxt[on * 2 + 1] = y1 + (y2 - y1) * tt; on++;
      }
    }
    const tmp = cur; cur = nxt; nxt = tmp;
    cn = on;
  }
  s.poly = cur;
  s.polyN = cn > 2 ? cn : 0;
}

export const voronoiDrift: BackgroundEngine = {
  key: "voronoi-drift",
  name: "Voronoi Drift",
  blurb: "Hair-thin cell walls gliding as hidden seeds migrate; a cell blushes now and then.",
  paramSchema: [
    { name: "cells", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Cells" },
    { name: "orbit", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Orbit size" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Drift speed" },
    { name: "wash", type: "number", min: 0, max: 1, step: 0.05, default: 0.6, label: "Cell wash" },
  ],
  init(w, h, p, pal) {
    const auto = Math.max(16, Math.min(MAX_SEEDS, Math.round((w * h) / 95000)));
    const n = Math.max(8, Math.min(MAX_SEEDS, Math.round(auto * lerp(0.7, 1.3, num(p, "cells", 0.5)))));
    const cols = Math.max(1, Math.round(Math.sqrt((n * w) / h)));
    const rows = Math.max(1, Math.ceil(n / cols));
    const cellW = w / cols, cellH = h / rows;
    // Shuffled jittered-grid anchors (seeded Fisher-Yates).
    const cellIdx: number[] = [];
    for (let i = 0; i < cols * rows; i++) cellIdx.push(i);
    for (let i = cellIdx.length - 1; i > 0; i--) {
      const j = (hash01(i + 331) * (i + 1)) | 0;
      const tmp = cellIdx[i]; cellIdx[i] = cellIdx[j]; cellIdx[j] = tmp;
    }
    const ax = new Float32Array(n), ay = new Float32Array(n), amp = new Float32Array(n);
    const tx = new Float32Array(n), ty = new Float32Array(n), ph1 = new Float32Array(n), ph2 = new Float32Array(n);
    const orbitMul = lerp(0.5, 1.4, num(p, "orbit", 0.5));
    for (let i = 0; i < n; i++) {
      const ci = cellIdx[i];
      ax[i] = (ci % cols + 0.5) * cellW + (hash01(i + 401) - 0.5) * 0.3 * cellW;
      ay[i] = ((ci / cols | 0) + 0.5) * cellH + (hash01(i + 503) - 0.5) * 0.3 * cellH;
      amp[i] = Math.min(lerp(30, 90, hash01(i + 601)) * orbitMul, 0.2 * Math.min(cellW, cellH));
      const v = lerp(4, 6.5, hash01(i + 701)) * lerp(0.6, 1.4, num(p, "speed", 0.5));
      tx[i] = (TAU * Math.max(8, amp[i])) / v;
      ty[i] = 1.27 * tx[i];
      ph1[i] = hash01(i + 809) * TAU;
      ph2[i] = hash01(i + 907) * TAU;
    }
    const wallRgb = mixRgb(pal.rgb.muted, pal.rgb.bg, 0.15);
    const washRgb = mixRgb(pal.rgb.accent, pal.rgb.bg, 0.15);
    const s: VoronoiState = {
      n, ax, ay, amp, tx, ty, ph1, ph2,
      sx: new Float32Array(n), sy: new Float32Array(n),
      segs: new Float32Array(MAX_WALLS * 4), segCount: 0,
      tick: 0,
      wallStr: rgbaStr([wallRgb[0] | 0, wallRgb[1] | 0, wallRgb[2] | 0], 1),
      washStr: rgbaStr([washRgb[0] | 0, washRgb[1] | 0, washRgb[2] | 0], 1),
      washCell: -1, washPhase: 0, washT: 0, washDur: lerp(2, 5, hash01(1013)), rng: 0,
      polyA: new Float32Array(64), polyB: new Float32Array(64), poly: new Float32Array(0), polyN: 0,
      washAlpha: num(p, "wash", 0.6),
      w, h,
    };
    // First frame (and the reduced-motion frame) already has walls.
    computeSeeds(s, 0);
    computeWalls(s);
    return s as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as VoronoiState;
    const { ctx } = d;
    // Wash state machine: idle -> attack(2s) -> hold(3s) -> release(3s).
    if (!d.reducedMotion) {
      s.washT += d.dt;
      if (s.washT >= s.washDur) {
        s.washT = 0;
        s.rng++;
        if (s.washPhase === 0) {
          let pick = (hash01(s.rng + 1117) * s.n) | 0;
          if (pick === s.washCell) pick = (pick + 1) % s.n;
          s.washCell = pick;
          s.washPhase = 1; s.washDur = 2;
        } else if (s.washPhase === 1) { s.washPhase = 2; s.washDur = 3; }
        else if (s.washPhase === 2) { s.washPhase = 3; s.washDur = 3; }
        else { s.washPhase = 0; s.washDur = lerp(2, 5, hash01(s.rng + 211)); }
      }
    }
    s.tick = (s.tick + 1) % 3;
    if (s.tick === 1 && !d.reducedMotion) {
      computeSeeds(s, d.t);
      computeWalls(s);
      if (s.washPhase !== 0) computeWashPoly(s);
    }
    const u = Math.min(1, s.washT / s.washDur);
    const env = s.washPhase === 1 ? smooth(0, 1, u) : s.washPhase === 2 ? 1 : s.washPhase === 3 ? 1 - smooth(0, 1, u) : 0;
    if (env > 0 && s.polyN > 2) {
      ctx.globalAlpha = Math.min(0.35, 0.28 * d.intensity * s.washAlpha * 2.2) * env;
      ctx.fillStyle = s.washStr;
      ctx.beginPath();
      ctx.moveTo(s.poly[0], s.poly[1]);
      for (let v = 1; v < s.polyN; v++) ctx.lineTo(s.poly[v * 2], s.poly[v * 2 + 1]);
      ctx.closePath();
      ctx.fill();
    }
    ctx.globalAlpha = Math.min(0.8, 1.1 * d.intensity);
    ctx.strokeStyle = s.wallStr;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i < s.segCount; i++) {
      ctx.moveTo(s.segs[i * 4], s.segs[i * 4 + 1]);
      ctx.lineTo(s.segs[i * 4 + 2], s.segs[i * 4 + 3]);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  },
};
