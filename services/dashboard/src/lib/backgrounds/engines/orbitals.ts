import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { makeCanvas, hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const TAU = Math.PI * 2;
const ORBITS = 3;

/* ============================ orbitals ============================ */
// Three barely-there elliptical tracks share one off-center focus; bodies
// glide along them in unhurried Kepler-flavored orbits (the focus is a true
// ellipse focus, so each body swings visibly near and far), one carrying a
// tiny accent moon. Tracks are one cached Path2D stroked once per frame;
// bodies/moon/focus glow are baked sprites.
interface OrbitalState {
  focusX: number; focusY: number;
  a: Float32Array; b: Float32Array; c: Float32Array; rot: Float32Array;
  omega: Float32Array; phase: Float32Array;
  moonR: number; moonT: number; moonP: number;
  tracks: Path2D;
  body: HTMLCanvasElement; moon: HTMLCanvasElement; glow: HTMLCanvasElement;
  trackStr: string;
  w: number; h: number;
}

function bakeRadial(size: number, rgb: [number, number, number], stops: [number, number][]): HTMLCanvasElement {
  const cnv = makeCanvas(size, size);
  const g = cnv.getContext("2d")!;
  const mid = size / 2;
  const grad = g.createRadialGradient(mid, mid, 0, mid, mid, mid - 2);
  for (const [pos, alpha] of stops) grad.addColorStop(pos, rgbaStr(rgb, alpha));
  g.fillStyle = grad;
  g.fillRect(0, 0, size, size);
  return cnv;
}

export const orbitals: BackgroundEngine = {
  key: "orbitals",
  name: "Orbitals",
  blurb: "Faint elliptical tracks around one focus; small bodies glide, one with a moon.",
  paramSchema: [
    { name: "size", type: "number", min: 0.7, max: 1.3, step: 0.05, default: 1, label: "System size" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Orbit speed" },
    { name: "brightness", type: "number", min: 0, max: 1, step: 0.05, default: 0.6, label: "Brightness" },
  ],
  init(w, h, p, pal) {
    const M = Math.min(w, h) * num(p, "size", 1);
    const focusX = w * (0.58 + (hash01(11) - 0.5) * 0.06);
    const focusY = h * (0.44 + (hash01(23) - 0.5) * 0.06);
    const aBase = [0.14, 0.26, 0.4];
    const eBase = [0.22, 0.18, 0.14];
    const vPeak = [11, 8.5, 6.5];
    const spMul = lerp(0.6, 1.4, num(p, "speed", 0.5));
    const a = new Float32Array(ORBITS), b = new Float32Array(ORBITS), c = new Float32Array(ORBITS);
    const rot = new Float32Array(ORBITS), omega = new Float32Array(ORBITS), phase = new Float32Array(ORBITS);
    const tracks = new Path2D();
    for (let i = 0; i < ORBITS; i++) {
      a[i] = aBase[i] * M;
      const e = eBase[i] + (hash01(i + 31) - 0.5) * 0.04;
      c[i] = e * a[i];
      b[i] = a[i] * Math.sqrt(1 - e * e);
      rot[i] = hash01(i + 47) * Math.PI * 0.31 + i * 1.1; // distinct by construction
      omega[i] = ((vPeak[i] * lerp(0.9, 1.1, hash01(i + 61))) / a[i]) * spMul;
      phase[i] = hash01(i + 79) * TAU;
      // Track subpath: center = focus + R(rot) * (-c, 0).
      const cosR = Math.cos(rot[i]), sinR = Math.sin(rot[i]);
      const centerX = focusX + cosR * -c[i];
      const centerY = focusY + sinR * -c[i];
      tracks.moveTo(focusX + cosR * (a[i] - c[i]), focusY + sinR * (a[i] - c[i]));
      tracks.ellipse(centerX, centerY, a[i], b[i], rot[i], 0, TAU);
    }
    const bodyRgb = mixRgb(pal.rgb.text, pal.rgb.bg, 0.3) as [number, number, number];
    const moonRgb = mixRgb(pal.rgb.accent, pal.rgb.bg, 0.1) as [number, number, number];
    const glowRgb = mixRgb(pal.rgb.accent, pal.rgb.bg, 0.5) as [number, number, number];
    const trackRgb = mixRgb(pal.rgb.muted, pal.rgb.bg, 0.35) as [number, number, number];
    return {
      focusX, focusY, a, b, c, rot, omega, phase,
      moonR: Math.max(12, Math.min(16, 0.018 * M)),
      moonT: lerp(18, 24, hash01(97)),
      moonP: hash01(113) * TAU,
      tracks,
      body: bakeRadial(48, bodyRgb, [[0, 1], [0.12, 1], [0.2, 0.35], [1, 0]]),
      moon: bakeRadial(32, moonRgb, [[0, 1], [0.4, 0.5], [1, 0]]),
      glow: bakeRadial(96, glowRgb, [[0, 0.7], [1, 0]]),
      trackStr: rgbaStr([trackRgb[0] | 0, trackRgb[1] | 0, trackRgb[2] | 0], 1),
      w, h,
    } as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as OrbitalState;
    const { ctx } = d;
    const bright = num(d.params, "brightness", 0.6);
    // Focus glow, then the static tracks.
    ctx.globalAlpha = Math.min(0.35, 0.25 * d.intensity * 2.2 * bright);
    ctx.drawImage(s.glow, s.focusX - 40, s.focusY - 40, 80, 80);
    ctx.globalAlpha = Math.min(0.6, 0.9 * d.intensity);
    ctx.strokeStyle = s.trackStr;
    ctx.lineWidth = 1;
    ctx.stroke(s.tracks);
    // Bodies (4 trig each), then the moon over its parent.
    let parentX = 0, parentY = 0;
    for (let i = 0; i < ORBITS; i++) {
      const u = s.omega[i] * d.t + s.phase[i];
      const ex = s.a[i] * Math.cos(u) - s.c[i];
      const ey = s.b[i] * Math.sin(u);
      const cosR = Math.cos(s.rot[i]), sinR = Math.sin(s.rot[i]);
      const x = s.focusX + cosR * ex - sinR * ey;
      const y = s.focusY + sinR * ex + cosR * ey;
      if (i === 1) { parentX = x; parentY = y; }
      ctx.globalAlpha = Math.min(0.6, 0.4 * d.intensity * 2.2 * bright);
      ctx.drawImage(s.body, x - 20, y - 20, 40, 40);
    }
    const mu = (TAU * d.t) / s.moonT + s.moonP;
    ctx.globalAlpha = Math.min(0.55, 0.36 * d.intensity * 2.2 * bright);
    ctx.drawImage(s.moon, parentX + Math.cos(mu) * s.moonR - 13, parentY + Math.sin(mu) * s.moonR - 13, 26, 26);
    ctx.globalAlpha = 1;
  },
};
