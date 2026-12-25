import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { makeCanvas, hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const CTRL = 7;
const SEG_SAMPLES = 32;
const SAMPLES = (CTRL - 1) * SEG_SAMPLES + 1; // 193
const WAYPOINTS = 5;
const TOKENS = 3;
const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/* ============================ lifecycle-drift ============================ */
// Capsule tokens glide along one faint sweeping Catmull-Rom curve past five
// soft waypoints - the five-phase task lifecycle as pure ornament. One-way
// conveyor travel on a single fixed visible path; the path and waypoints
// never move. Waypoints brighten as a token approaches (alpha only). A
// short thick round-capped segment IS the capsule: it stays tangent-aligned
// through curves with no rotation transforms.

// External hook: a future task-event bus can call spawnLifecycleToken() and
// the active renderer spawns through the same path as the idle scheduler
// (pool cap applies; dropped silently when full).
let pendingTokens = 0;
export function spawnLifecycleToken(): void {
  if (pendingTokens < 4) pendingTokens++;
}

interface DriftState {
  sx: Float32Array; sy: Float32Array; cum: Float32Array; total: number;
  path: Path2D;
  waypointD: Float32Array; wx: Float32Array; wy: Float32Array;
  active: Uint8Array; dist: Float32Array; speed: Float32Array; capLen: Float32Array; ptr: Uint16Array;
  nextSpawnIn: number; rng: number;
  wpSprite: HTMLCanvasElement;
  pathStr: string; tokenStr: string;
  gw: number;
  w: number; h: number;
}

function posAt(s: DriftState, dist: number, slot: number, out: Float32Array): void {
  let ptr = s.ptr[slot];
  const clamped = Math.min(dist, s.total - 0.001);
  while (ptr < SAMPLES - 2 && s.cum[ptr + 1] < clamped) ptr++;
  s.ptr[slot] = ptr;
  const span = s.cum[ptr + 1] - s.cum[ptr] || 1;
  const f = Math.max(0, Math.min(1, (clamped - s.cum[ptr]) / span));
  out[0] = s.sx[ptr] + (s.sx[ptr + 1] - s.sx[ptr]) * f;
  out[1] = s.sy[ptr] + (s.sy[ptr + 1] - s.sy[ptr]) * f;
  const dx = s.sx[ptr + 1] - s.sx[ptr], dy = s.sy[ptr + 1] - s.sy[ptr];
  const m = Math.sqrt(dx * dx + dy * dy) || 1;
  out[2] = dx / m;
  out[3] = dy / m;
}
const POS_SCRATCH = new Float32Array(4);

function spawnToken(s: DriftState): void {
  for (let i = 0; i < TOKENS; i++) {
    if (!s.active[i]) {
      s.active[i] = 1;
      s.dist[i] = 0;
      s.ptr[i] = 0;
      s.speed[i] = lerp(8, 12, hash01(++s.rng));
      s.capLen[i] = lerp(12, 16, hash01(++s.rng));
      return;
    }
  }
}

export const lifecycleDrift: BackgroundEngine = {
  key: "lifecycle-drift",
  name: "Lifecycle Drift",
  blurb: "Tiny capsules gliding along one sweeping path past five soft waypoints.",
  paramSchema: [
    { name: "cadence", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Token rate" },
    { name: "presence", type: "number", min: 0, max: 1, step: 0.05, default: 0.6, label: "Presence" },
  ],
  init(w, h, _p, pal) {
    // Control points: evenly spaced x with jitter, meandering y in one sweep.
    const m = 48;
    const px: number[] = [];
    const py: number[] = [];
    let rng = 11003;
    let y = lerp(0.35, 0.55, hash01(++rng)) * h;
    let sign = hash01(++rng) < 0.5 ? 1 : -1;
    for (let i = 0; i < CTRL; i++) {
      let x = -m + (i / (CTRL - 1)) * (w + 2 * m);
      if (i > 0 && i < CTRL - 1) x += (hash01(++rng) - 0.5) * 0.06 * w;
      px.push(x);
      py.push(y);
      const step = lerp(0.08, 0.16, hash01(++rng)) * h * sign;
      sign = -sign;
      y = Math.max(0.28 * h, Math.min(0.74 * h, y + step));
    }
    // Catmull-Rom with reflected phantoms, 193 samples + cumulative arc.
    const sx = new Float32Array(SAMPLES), sy = new Float32Array(SAMPLES), cum = new Float32Array(SAMPLES);
    const gx = (i: number) => (i < 0 ? 2 * px[0] - px[1] : i >= CTRL ? 2 * px[CTRL - 1] - px[CTRL - 2] : px[i]);
    const gy = (i: number) => (i < 0 ? 2 * py[0] - py[1] : i >= CTRL ? 2 * py[CTRL - 1] - py[CTRL - 2] : py[i]);
    let out = 0;
    for (let seg = 0; seg < CTRL - 1; seg++) {
      const x0 = gx(seg - 1), x1 = gx(seg), x2 = gx(seg + 1), x3 = gx(seg + 2);
      const y0 = gy(seg - 1), y1 = gy(seg), y2 = gy(seg + 1), y3 = gy(seg + 2);
      const last = seg === CTRL - 2 ? SEG_SAMPLES + 1 : SEG_SAMPLES;
      for (let k = 0; k < last; k++) {
        const u = k / SEG_SAMPLES, u2 = u * u, u3 = u2 * u;
        sx[out] = 0.5 * (2 * x1 + (-x0 + x2) * u + (2 * x0 - 5 * x1 + 4 * x2 - x3) * u2 + (-x0 + 3 * x1 - 3 * x2 + x3) * u3);
        sy[out] = 0.5 * (2 * y1 + (-y0 + y2) * u + (2 * y0 - 5 * y1 + 4 * y2 - y3) * u2 + (-y0 + 3 * y1 - 3 * y2 + y3) * u3);
        if (out > 0) {
          const dx = sx[out] - sx[out - 1], dy = sy[out] - sy[out - 1];
          cum[out] = cum[out - 1] + Math.sqrt(dx * dx + dy * dy);
        }
        out++;
      }
    }
    const total = cum[SAMPLES - 1];
    const path = new Path2D();
    path.moveTo(sx[0], sy[0]);
    for (let i = 1; i < SAMPLES; i++) path.lineTo(sx[i], sy[i]);
    // Waypoints at jittered arc fractions.
    const waypointD = new Float32Array(WAYPOINTS), wx = new Float32Array(WAYPOINTS), wy = new Float32Array(WAYPOINTS);
    const fracs = [0.14, 0.32, 0.5, 0.68, 0.86];
    for (let j = 0; j < WAYPOINTS; j++) {
      waypointD[j] = (fracs[j] + (hash01(++rng) - 0.5) * 0.03) * total;
      // Inline posAt for waypoint placement (separate ptr).
      let ptr = 0;
      while (ptr < SAMPLES - 2 && cum[ptr + 1] < waypointD[j]) ptr++;
      const span = cum[ptr + 1] - cum[ptr] || 1;
      const f = (waypointD[j] - cum[ptr]) / span;
      wx[j] = sx[ptr] + (sx[ptr + 1] - sx[ptr]) * f;
      wy[j] = sy[ptr] + (sy[ptr + 1] - sy[ptr]) * f;
    }
    // Waypoint glow sprite.
    const wpRgb = mixRgb(pal.rgb.accent, pal.rgb.bg, 0.2) as [number, number, number];
    const wpSprite = makeCanvas(96, 96);
    const g = wpSprite.getContext("2d")!;
    const grad = g.createRadialGradient(48, 48, 0, 48, 48, 46);
    grad.addColorStop(0, rgbaStr(wpRgb, 1));
    grad.addColorStop(0.5, rgbaStr(wpRgb, 0.35));
    grad.addColorStop(1, rgbaStr(wpRgb, 0));
    g.fillStyle = grad;
    g.fillRect(0, 0, 96, 96);
    const pathRgb = mixRgb(pal.rgb.muted, pal.rgb.bg, 0.25) as [number, number, number];
    const tokenRgb = mixRgb(pal.rgb.text, pal.rgb.bg, 0.3) as [number, number, number];
    const s: DriftState = {
      sx, sy, cum, total, path,
      waypointD, wx, wy,
      active: new Uint8Array(TOKENS), dist: new Float32Array(TOKENS), speed: new Float32Array(TOKENS),
      capLen: new Float32Array(TOKENS), ptr: new Uint16Array(TOKENS),
      nextSpawnIn: lerp(2, 5, hash01(++rng)),
      rng,
      wpSprite,
      pathStr: rgbaStr(pathRgb, 1), tokenStr: rgbaStr(tokenRgb, 1),
      gw: Math.max(20, Math.min(30, 0.032 * Math.min(w, h))),
      w, h,
    };
    // Pre-roll: one token near the center waypoint for the first frame.
    spawnToken(s);
    s.dist[0] = 0.45 * total;
    return s as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as DriftState;
    const { ctx } = d;
    const dt = Math.min(0.1, d.dt);
    const presence = num(d.params, "presence", 0.6);
    if (!d.reducedMotion) {
      while (pendingTokens > 0) { pendingTokens--; spawnToken(s); }
      s.nextSpawnIn -= dt;
      if (s.nextSpawnIn <= 0) {
        let free = false;
        for (let i = 0; i < TOKENS; i++) if (!s.active[i]) free = true;
        if (free) {
          spawnToken(s);
          s.nextSpawnIn = lerp(10, 20, hash01(++s.rng)) * lerp(1.5, 0.6, num(d.params, "cadence", 0.5));
        }
      }
      for (let i = 0; i < TOKENS; i++) {
        if (!s.active[i]) continue;
        s.dist[i] += s.speed[i] * dt;
        if (s.dist[i] >= s.total) s.active[i] = 0;
      }
    }
    // Path.
    ctx.globalAlpha = Math.min(0.5, 0.8 * d.intensity * presence);
    ctx.strokeStyle = s.pathStr;
    ctx.lineWidth = 2;
    ctx.stroke(s.path);
    // Waypoints: brighten as any live token approaches (alpha only).
    for (let j = 0; j < WAYPOINTS; j++) {
      let bright = 0;
      for (let i = 0; i < TOKENS; i++) {
        if (!s.active[i]) continue;
        const u = s.dist[i] / s.total;
        const env = smooth(0, 0.08, u) * (1 - smooth(0.92, 1, u));
        bright = Math.max(bright, env * Math.max(0, 1 - Math.abs(s.dist[i] - s.waypointD[j]) / 70));
      }
      ctx.globalAlpha = Math.min(0.55, (0.3 + 0.18 * bright) * d.intensity * 2.2 * presence);
      ctx.drawImage(s.wpSprite, s.wx[j] - s.gw, s.wy[j] - s.gw, 2 * s.gw, 2 * s.gw);
    }
    // Tokens: short thick round-capped segments, tangent-aligned for free.
    ctx.strokeStyle = s.tokenStr;
    ctx.lineWidth = 5;
    ctx.lineCap = "round";
    for (let i = 0; i < TOKENS; i++) {
      if (!s.active[i]) continue;
      const u = s.dist[i] / s.total;
      const env = smooth(0, 0.08, u) * (1 - smooth(0.92, 1, u));
      if (env <= 0.004) continue;
      posAt(s, s.dist[i], i, POS_SCRATCH);
      ctx.globalAlpha = Math.min(0.7, 0.6 * d.intensity * 2.2 * presence) * env;
      ctx.beginPath();
      ctx.moveTo(POS_SCRATCH[0], POS_SCRATCH[1]);
      ctx.lineTo(POS_SCRATCH[0] - POS_SCRATCH[2] * s.capLen[i], POS_SCRATCH[1] - POS_SCRATCH[3] * s.capLen[i]);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.lineCap = "butt";
  },
};
