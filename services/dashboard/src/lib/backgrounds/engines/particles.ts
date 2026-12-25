import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { bakeDisc, fsin, fcos, hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const str = (p: EngineParams, k: string, d: string) => (typeof p[k] === "string" ? (p[k] as string) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/* ============================ drift-field ============================ */
interface DriftState {
  n: number; x: Float32Array; y: Float32Array; vx: Float32Array; vy: Float32Array;
  ph: Float32Array; tier: Uint8Array; accent: Uint8Array; a: Float32Array;
  discs: HTMLCanvasElement[]; accentDiscs: HTMLCanvasElement[]; w: number; h: number;
}
export const driftField: BackgroundEngine = {
  key: "drift-field",
  name: "Drift Field",
  blurb: "A near-still haze of soft motes drifting like dust in a sunbeam. The calm default.",
  paramSchema: [
    { name: "density", type: "number", min: 0, max: 1, step: 0.05, default: 0.4, label: "Density" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.35, label: "Drift speed" },
    { name: "scale", type: "number", min: 0.5, max: 2, step: 0.1, default: 1, label: "Mote size" },
    { name: "sway", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Sway" },
    { name: "direction", type: "enum", options: ["up", "down", "left", "right", "radial"], default: "up", label: "Direction" },
  ],
  init(w, h, p, pal) {
    const n = Math.round(lerp(20, 220, num(p, "density", 0.4)));
    const scale = num(p, "scale", 1);
    const mote = mixRgb(pal.rgb.muted, pal.rgb.bg, 0.35);
    const discs = [bakeDisc(16 * scale, mote, 0.5), bakeDisc(26 * scale, mote, 0.4)];
    const accentDiscs = [bakeDisc(16 * scale, pal.rgb.accent, 0.55), bakeDisc(26 * scale, pal.rgb.accent, 0.45)];
    const x = new Float32Array(n), y = new Float32Array(n), vx = new Float32Array(n), vy = new Float32Array(n);
    const ph = new Float32Array(n), tier = new Uint8Array(n), accent = new Uint8Array(n), a = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      x[i] = hash01(i) * w; y[i] = hash01(i + 9973) * h;
      ph[i] = hash01(i + 4441) * Math.PI * 2;
      tier[i] = hash01(i + 17) < 0.5 ? 0 : 1;
      accent[i] = hash01(i + 31) < 0.1 ? 1 : 0;
      a[i] = 0.25 + hash01(i + 53) * 0.55;
      vx[i] = (hash01(i + 71) - 0.5) * 0.2; vy[i] = (hash01(i + 91) - 0.5) * 0.2;
    }
    return { n, x, y, vx, vy, ph, tier, accent, a, discs, accentDiscs, w, h } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as DriftState;
    const { ctx } = d;
    const dir = str(d.params, "direction", "up");
    const sp = num(d.params, "speed", 0.35) * 28 * d.dt; // px/sec scaled
    const sway = num(d.params, "sway", 0.5) * 14;
    const cx = s.w / 2, cy = s.h / 2;
    for (let i = 0; i < s.n; i++) {
      const swx = fsin(d.t * 0.6 + s.ph[i]) * sway;
      if (dir === "up") s.y[i] -= sp;
      else if (dir === "down") s.y[i] += sp;
      else if (dir === "left") s.x[i] -= sp;
      else if (dir === "right") s.x[i] += sp;
      else { const ang = Math.atan2(s.y[i] - cy, s.x[i] - cx); s.x[i] += fcos(ang) * sp; s.y[i] += fsin(ang) * sp; }
      let px = s.x[i] + (dir === "up" || dir === "down" ? swx : 0);
      let py = s.y[i] + (dir === "left" || dir === "right" ? swx : 0);
      // wrap
      if (s.x[i] < -30) s.x[i] = s.w + 30; if (s.x[i] > s.w + 30) s.x[i] = -30;
      if (s.y[i] < -30) s.y[i] = s.h + 30; if (s.y[i] > s.h + 30) s.y[i] = -30;
      if (dir === "radial" && (Math.abs(s.x[i] - cx) > s.w * 0.7 || Math.abs(s.y[i] - cy) > s.h * 0.7)) {
        s.x[i] = cx + (hash01(i + (d.t | 0)) - 0.5) * 40; s.y[i] = cy + (hash01(i + 7) - 0.5) * 40;
      }
      const disc = s.accent[i] ? s.accentDiscs[s.tier[i]] : s.discs[s.tier[i]];
      ctx.globalAlpha = s.a[i] * d.intensity;
      ctx.drawImage(disc, (px - disc.width / 2) | 0, (py - disc.height / 2) | 0);
    }
    ctx.globalAlpha = 1;
  },
};

/* ============================ constellation ============================ */
interface NodeState {
  n: number; x: Float32Array; y: Float32Array; vx: Float32Array; vy: Float32Array; pulse: Float32Array;
  disc: HTMLCanvasElement; accentDisc: HTMLCanvasElement; w: number; h: number;
  line: [number, number, number]; node: [number, number, number]; accent: [number, number, number];
}
export const constellation: BackgroundEngine = {
  key: "constellation",
  name: "Constellation",
  blurb: "Drifting nodes linked by faint hairlines when near - a living network mesh.",
  paramSchema: [
    { name: "density", type: "number", min: 0, max: 1, step: 0.05, default: 0.4, label: "Nodes" },
    { name: "linkDist", type: "number", min: 0.1, max: 1, step: 0.05, default: 0.5, label: "Link reach" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.3, label: "Drift speed" },
    { name: "pulse", type: "number", min: 0, max: 1, step: 0.05, default: 0.25, label: "Pulse rate" },
    { name: "lineWeight", type: "number", min: 0.5, max: 1.5, step: 0.05, default: 0.75, label: "Line weight" },
  ],
  init(w, h, p, pal) {
    const n = Math.round(lerp(40, 90, num(p, "density", 0.4)));
    const x = new Float32Array(n), y = new Float32Array(n), vx = new Float32Array(n), vy = new Float32Array(n), pulse = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      x[i] = hash01(i) * w; y[i] = hash01(i + 5) * h;
      const ang = hash01(i + 11) * Math.PI * 2;
      vx[i] = Math.cos(ang); vy[i] = Math.sin(ang); pulse[i] = hash01(i + 19);
    }
    return {
      n, x, y, vx, vy, pulse, w, h,
      disc: bakeDisc(7, mixRgb(pal.rgb.muted, pal.rgb.bg, 0.2), 0.7),
      accentDisc: bakeDisc(9, pal.rgb.accent, 0.85),
      line: pal.rgb.muted, node: pal.rgb.muted, accent: pal.rgb.accent,
    } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as NodeState;
    const { ctx, palette } = d;
    const sp = num(d.params, "speed", 0.3) * 18 * d.dt;
    const maxD = lerp(0.06, 0.22, num(d.params, "linkDist", 0.5)) * Math.min(s.w, s.h);
    const maxD2 = maxD * maxD;
    const lw = num(d.params, "lineWeight", 0.75);
    const lineRgb = palette.rgb.muted;
    // move + wrap
    for (let i = 0; i < s.n; i++) {
      s.x[i] += s.vx[i] * sp; s.y[i] += s.vy[i] * sp;
      if (s.x[i] < -10) s.x[i] = s.w + 10; if (s.x[i] > s.w + 10) s.x[i] = -10;
      if (s.y[i] < -10) s.y[i] = s.h + 10; if (s.y[i] > s.h + 10) s.y[i] = -10;
    }
    // spatial grid
    const cell = maxD || 1;
    const cols = Math.max(1, Math.ceil(s.w / cell)), rows = Math.max(1, Math.ceil(s.h / cell));
    const buckets: number[][] = new Array(cols * rows);
    for (let i = 0; i < s.n; i++) {
      const c = Math.min(cols - 1, Math.max(0, (s.x[i] / cell) | 0));
      const r = Math.min(rows - 1, Math.max(0, (s.y[i] / cell) | 0));
      const b = r * cols + c; (buckets[b] || (buckets[b] = [])).push(i);
    }
    // batched strokes in 3 alpha tiers
    const tiers = 3;
    const paths: Path2D[] = [new Path2D(), new Path2D(), new Path2D()];
    for (let c = 0; c < cols; c++) for (let r = 0; r < rows; r++) {
      const a = buckets[r * cols + c]; if (!a) continue;
      for (let dc = 0; dc <= 1; dc++) for (let dr = -1; dr <= 1; dr++) {
        if (dc === 0 && dr < 0) continue;
        const nc = c + dc, nr = r + dr; if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;
        const bArr = buckets[nr * cols + nc]; if (!bArr) continue;
        for (let ii = 0; ii < a.length; ii++) for (let jj = 0; jj < bArr.length; jj++) {
          const i = a[ii], j = bArr[jj]; if (j <= i) continue;
          const dx = s.x[i] - s.x[j], dy = s.y[i] - s.y[j]; const dd = dx * dx + dy * dy;
          if (dd > maxD2) continue;
          const closeness = 1 - Math.sqrt(dd) / maxD;
          const tier = Math.min(tiers - 1, (closeness * tiers) | 0);
          paths[tier].moveTo(s.x[i], s.y[i]); paths[tier].lineTo(s.x[j], s.y[j]);
        }
      }
    }
    ctx.lineWidth = lw;
    for (let tIdx = 0; tIdx < tiers; tIdx++) {
      ctx.strokeStyle = rgbaStr(lineRgb, (0.05 + tIdx * 0.07) * d.intensity * 1.6);
      ctx.stroke(paths[tIdx]);
    }
    // nodes
    const pr = num(d.params, "pulse", 0.25);
    for (let i = 0; i < s.n; i++) {
      const active = pr > 0 && (fsin(d.t * (0.4 + s.pulse[i]) + s.pulse[i] * 6) > 0.85);
      const disc = active ? s.accentDisc : s.disc;
      ctx.globalAlpha = (active ? 0.85 : 0.5) * d.intensity;
      ctx.drawImage(disc, (s.x[i] - disc.width / 2) | 0, (s.y[i] - disc.height / 2) | 0);
    }
    ctx.globalAlpha = 1;
  },
};

/* ============================ rain-trails ============================ */
interface RainState { n: number; x: Float32Array; y: Float32Array; len: Float32Array; spd: Float32Array; accent: Uint8Array; w: number; h: number; drop: [number, number, number]; acc: [number, number, number]; }
export const rainTrails: BackgroundEngine = {
  key: "rain-trails",
  name: "Rain Trails",
  blurb: "Fine streaks falling like soft rain on glass, with gentle comet tails.",
  selfClears: true,
  paramSchema: [
    { name: "density", type: "number", min: 0, max: 1, step: 0.05, default: 0.4, label: "Density" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.4, label: "Fall speed" },
    { name: "trail", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Trail length" },
    { name: "direction", type: "enum", options: ["down", "up", "left", "right"], default: "down", label: "Direction" },
    { name: "accentFraction", type: "number", min: 0, max: 0.3, step: 0.02, default: 0.08, label: "Accent streaks" },
  ],
  init(w, h, p, pal) {
    const n = Math.round(lerp(30, 160, num(p, "density", 0.4)));
    const accF = num(p, "accentFraction", 0.08);
    const x = new Float32Array(n), y = new Float32Array(n), len = new Float32Array(n), spd = new Float32Array(n), accent = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      x[i] = hash01(i) * w; y[i] = hash01(i + 3) * h;
      len[i] = 8 + hash01(i + 7) * 22; spd[i] = 0.5 + hash01(i + 13);
      accent[i] = hash01(i + 23) < accF ? 1 : 0;
    }
    return { n, x, y, len, spd, accent, w, h, drop: mixRgb(pal.rgb.muted, pal.rgb.bg, 0.15), acc: pal.rgb.accent } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as RainState;
    const { ctx, palette } = d;
    const dir = str(d.params, "direction", "down");
    const trail = lerp(0.25, 0.04, num(d.params, "trail", 0.5));
    // fade overlay = the trail (replaces clear)
    if (d.reducedMotion) { ctx.fillStyle = palette.bg; ctx.fillRect(0, 0, s.w, s.h); }
    else { ctx.globalAlpha = 1; ctx.fillStyle = rgbaStr(palette.rgb.bg, trail); ctx.fillRect(0, 0, s.w, s.h); }
    const base = num(d.params, "speed", 0.4) * 180 * d.dt;
    const horizontal = dir === "left" || dir === "right";
    for (let i = 0; i < s.n; i++) {
      const v = base * s.spd[i] * (dir === "up" || dir === "left" ? -1 : 1);
      if (horizontal) { s.x[i] += v; } else { s.y[i] += v; }
      if (s.x[i] < -30) s.x[i] = s.w + 30; if (s.x[i] > s.w + 30) s.x[i] = -30;
      if (s.y[i] < -30) s.y[i] = s.h + 30; if (s.y[i] > s.h + 30) s.y[i] = -30;
      const rgb = s.accent[i] ? s.acc : palette.rgb.muted;
      ctx.fillStyle = rgbaStr(rgb, (s.accent[i] ? 0.5 : 0.35) * d.intensity);
      if (horizontal) ctx.fillRect(s.x[i] | 0, s.y[i] | 0, s.len[i], 1.4);
      else ctx.fillRect(s.x[i] | 0, s.y[i] | 0, 1.4, s.len[i]);
    }
    ctx.globalAlpha = 1;
  },
};

/* ============================ orbits ============================ */
interface OrbitState { rings: HTMLCanvasElement; sat: HTMLCanvasElement; satA: HTMLCanvasElement; wedge: HTMLCanvasElement | null; w: number; h: number; satN: number; satR: Float32Array; satRing: Uint8Array; satA0: Float32Array; satAcc: Uint8Array; ringR: number[]; ecc: number; }
export const orbits: BackgroundEngine = {
  key: "orbits",
  name: "Orbits",
  blurb: "Faint concentric rings with satellites and an optional radar sweep.",
  paramSchema: [
    { name: "rings", type: "number", min: 1, max: 5, step: 1, default: 3, label: "Rings" },
    { name: "satellites", type: "number", min: 0, max: 12, step: 1, default: 5, label: "Satellites" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.3, label: "Orbit speed" },
    { name: "sweep", type: "number", min: 0, max: 1, step: 0.05, default: 0.2, label: "Radar sweep" },
    { name: "eccentricity", type: "number", min: 0, max: 0.5, step: 0.05, default: 0.15, label: "Ellipse" },
  ],
  init(w, h, p, pal) {
    const ringsN = Math.round(num(p, "rings", 3));
    const ecc = num(p, "eccentricity", 0.15);
    const cx = w / 2, cy = h / 2;
    const maxR = Math.min(w, h) * 0.42;
    const ringR: number[] = [];
    for (let i = 0; i < ringsN; i++) ringR.push(maxR * ((i + 1) / ringsN));
    const rings = document.createElement("canvas"); rings.width = w; rings.height = h;
    const rg = rings.getContext("2d")!;
    rg.strokeStyle = rgbaStr(pal.rgb.muted, 0.5); rg.lineWidth = 1;
    for (const r of ringR) { rg.beginPath(); rg.ellipse(cx, cy, r, r * (1 - ecc), 0, 0, Math.PI * 2); rg.stroke(); }
    const satN = Math.round(num(p, "satellites", 5));
    const satR = new Float32Array(satN), satRing = new Uint8Array(satN), satA0 = new Float32Array(satN), satAcc = new Uint8Array(satN);
    for (let i = 0; i < satN; i++) { satRing[i] = i % ringsN; satR[i] = ringR[satRing[i]]; satA0[i] = hash01(i) * Math.PI * 2; satAcc[i] = i === 0 ? 1 : 0; }
    let wedge: HTMLCanvasElement | null = null;
    const sweep = num(p, "sweep", 0.2);
    if (sweep > 0) {
      const ws = Math.ceil(maxR);
      wedge = document.createElement("canvas"); wedge.width = ws; wedge.height = ws;
      const wg = wedge.getContext("2d")!;
      const grad = wg.createConicGradient ? wg.createConicGradient(0, 0, ws / 2) : null;
      if (grad) {
        grad.addColorStop(0, rgbaStr(pal.rgb.accent, sweep * 0.5));
        grad.addColorStop(0.12, rgbaStr(pal.rgb.accent, 0));
        grad.addColorStop(1, rgbaStr(pal.rgb.accent, 0));
        wg.translate(ws / 2, ws / 2); wg.fillStyle = grad; wg.beginPath(); wg.arc(0, 0, ws / 2, 0, Math.PI * 2); wg.fill();
      } else wedge = null;
    }
    return {
      rings, sat: bakeDisc(9, mixRgb(pal.rgb.muted, pal.rgb.bg, 0.1), 0.8), satA: bakeDisc(11, pal.rgb.accent, 0.9),
      wedge, w, h, satN, satR, satRing, satA0, satAcc, ringR, ecc,
    } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as OrbitState;
    const { ctx } = d;
    const cx = s.w / 2, cy = s.h / 2;
    ctx.globalAlpha = d.intensity; ctx.drawImage(s.rings, 0, 0); ctx.globalAlpha = 1;
    if (s.wedge && !d.reducedMotion) {
      const ang = d.t * 0.5;
      ctx.save(); ctx.translate(cx, cy); ctx.rotate(ang); ctx.globalAlpha = d.intensity;
      ctx.drawImage(s.wedge, -s.wedge.width / 2, -s.wedge.height / 2); ctx.restore(); ctx.globalAlpha = 1;
    }
    const sp = num(d.params, "speed", 0.3);
    for (let i = 0; i < s.satN; i++) {
      const ang = s.satA0[i] + d.t * (0.3 + sp) * (s.satRing[i] % 2 === 0 ? 1 : -1) * (0.6 + 0.2 * s.satRing[i]);
      const px = cx + fcos(ang) * s.satR[i];
      const py = cy + fsin(ang) * s.satR[i] * (1 - s.ecc);
      const disc = s.satAcc[i] ? s.satA : s.sat;
      ctx.globalAlpha = 0.8 * d.intensity;
      ctx.drawImage(disc, (px - disc.width / 2) | 0, (py - disc.height / 2) | 0);
    }
    ctx.globalAlpha = 1;
  },
};
