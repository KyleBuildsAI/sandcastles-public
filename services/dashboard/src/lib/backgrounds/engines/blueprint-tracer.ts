import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/* ============================ blueprint-tracer ============================ */
// Faint schematic polylines draw themselves in, hold, then un-draw as the
// tail catches up - idle drafting. All motion is lineDashOffset arithmetic on
// a cached Path2D with dash pattern [P, P]: draw-on uses offset P - headDist,
// retract uses the non-negative 2P - tailDist. Fresh geometry only at the
// idle->draw boundary (roughly once a minute per line); ordinary frames
// allocate nothing.
const DRAW = 0, HOLD = 1, RETRACT = 2, IDLE = 3;
interface TracerLine {
  verts: number[]; cum: number[]; total: number;
  path: Path2D; dashPat: [number, number];
  phase: number; u: number; v: number; holdDur: number; idleDur: number;
}
interface TracerState {
  lines: TracerLine[];
  rng: number;
  lineStr: string; tickStr: string;
  w: number; h: number;
}
const EMPTY_DASH: number[] = [];

function generatePath(s: TracerState): TracerLine {
  const bx0 = 0.12 * s.w, bx1 = 0.88 * s.w, by0 = 0.12 * s.h, by1 = 0.88 * s.h;
  for (let attempt = 0; attempt < 10; attempt++) {
    const target = lerp(300, 700, hash01(++s.rng));
    const verts: number[] = [];
    const cum: number[] = [0];
    let x = lerp(bx0, bx1, hash01(++s.rng));
    let y = lerp(by0, by1, hash01(++s.rng));
    let heading = ((hash01(++s.rng) * 4) | 0) * (Math.PI / 2);
    verts.push(x, y);
    let total = 0;
    while (total < target && cum.length <= 8) {
      let placed = false;
      for (let roll = 0; roll < 8; roll++) {
        const turn = (hash01(++s.rng) < 0.7 ? Math.PI / 2 : Math.PI / 4) * (hash01(++s.rng) < 0.5 ? 1 : -1);
        const tryHeading = verts.length === 2 ? heading : heading + turn;
        const len = lerp(60, 160, hash01(++s.rng));
        const nx = x + Math.cos(tryHeading) * len;
        const ny = y + Math.sin(tryHeading) * len;
        if (nx < bx0 || nx > bx1 || ny < by0 || ny > by1) continue;
        x = nx; y = ny; heading = tryHeading;
        verts.push(x, y);
        total += len;
        cum.push(total);
        placed = true;
        break;
      }
      if (!placed) break; // terminate the path at this vertex
    }
    if (cum.length - 1 >= 3 && total >= 200) {
      const path = new Path2D();
      path.moveTo(verts[0], verts[1]);
      for (let i = 1; i * 2 < verts.length; i++) path.lineTo(verts[i * 2], verts[i * 2 + 1]);
      return {
        verts, cum, total, path,
        dashPat: [total, total],
        phase: DRAW, u: 0,
        v: lerp(15, 20, hash01(++s.rng)),
        holdDur: lerp(5, 8, hash01(++s.rng)),
        idleDur: lerp(3, 8, hash01(++s.rng)),
      };
    }
  }
  // Cap reached: accept a degenerate straight fallback (still valid geometry).
  const fx = 0.2 * s.w, fy = 0.5 * s.h;
  const path = new Path2D();
  path.moveTo(fx, fy); path.lineTo(fx + 150, fy); path.lineTo(fx + 150, fy + 120); path.lineTo(fx + 300, fy + 120);
  return { verts: [fx, fy, fx + 150, fy, fx + 150, fy + 120, fx + 300, fy + 120], cum: [0, 150, 270, 420], total: 420, path, dashPat: [420, 420], phase: DRAW, u: 0, v: 17, holdDur: 6, idleDur: 5 };
}

export const blueprintTracer: BackgroundEngine = {
  key: "blueprint-tracer",
  name: "Blueprint Tracer",
  blurb: "Idle drafting: schematic lines draw themselves in, hold, and un-draw.",
  paramSchema: [
    { name: "lines", type: "number", min: 1, max: 4, step: 1, default: 3, label: "Lines" },
    { name: "speed", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Pen speed" },
    { name: "brightness", type: "number", min: 0, max: 1, step: 0.05, default: 0.6, label: "Brightness" },
  ],
  init(w, h, p, pal) {
    const lineRgb = mixRgb(pal.rgb.accent, pal.rgb.bg, 0.2);
    const s: TracerState = {
      lines: [], rng: 7001,
      lineStr: rgbaStr([lineRgb[0] | 0, lineRgb[1] | 0, lineRgb[2] | 0], 1),
      tickStr: rgbaStr(pal.rgb.accent, 1),
      w, h,
    };
    const n = Math.min(Math.round(num(p, "lines", 3)), Math.min(w, h) < 500 ? 2 : 4);
    for (let i = 0; i < n; i++) s.lines.push(generatePath(s));
    // Stagger so the first (and reduced-motion) frame shows one partial trace
    // plus one complete one.
    if (s.lines[0]) { s.lines[0].phase = DRAW; s.lines[0].u = (0.6 * s.lines[0].total) / s.lines[0].v; }
    if (s.lines[1]) { s.lines[1].phase = HOLD; s.lines[1].u = 0; }
    if (s.lines[2]) { s.lines[2].phase = IDLE; s.lines[2].u = s.lines[2].idleDur / 2; }
    return s as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as TracerState;
    const { ctx } = d;
    const speedMul = lerp(0.6, 1.5, num(d.params, "speed", 0.5));
    const bright = num(d.params, "brightness", 0.6);
    ctx.lineWidth = 1;
    ctx.strokeStyle = s.lineStr;
    ctx.globalAlpha = Math.min(0.75, 1.7 * d.intensity * bright);
    const tickLo: number[] = TICK_SCRATCH;
    let tickCount = 0;
    for (const line of s.lines) {
      if (!d.reducedMotion) {
        line.u += d.dt * (line.phase === DRAW || line.phase === RETRACT ? speedMul : 1);
        const dur = line.phase === DRAW || line.phase === RETRACT ? line.total / line.v : line.phase === HOLD ? line.holdDur : line.idleDur;
        if (line.u >= dur) {
          line.u = 0;
          if (line.phase === IDLE) {
            const fresh = generatePath(s);
            line.verts = fresh.verts; line.cum = fresh.cum; line.total = fresh.total;
            line.path = fresh.path; line.dashPat = fresh.dashPat;
            line.v = fresh.v; line.holdDur = fresh.holdDur; line.idleDur = fresh.idleDur;
            line.phase = DRAW;
          } else line.phase++;
        }
      }
      if (line.phase === IDLE) continue;
      const P = line.total;
      const headDist = line.phase === DRAW ? Math.min(P, line.v * line.u * speedMul) : P;
      const tailDist = line.phase === RETRACT ? Math.min(P, line.v * line.u * speedMul) : 0;
      ctx.setLineDash(line.dashPat);
      ctx.lineDashOffset = line.phase === DRAW ? P - headDist : line.phase === HOLD ? 0 : 2 * P - tailDist;
      ctx.stroke(line.path);
      // Junction ticks: visible while the pen has passed and the tail hasn't.
      for (let i = 1; i < line.cum.length - 1; i++) {
        if (tailDist < line.cum[i] && line.cum[i] <= headDist && tickCount < 60) {
          tickLo[tickCount * 2] = line.verts[i * 2];
          tickLo[tickCount * 2 + 1] = line.verts[i * 2 + 1];
          tickCount++;
        }
      }
    }
    ctx.setLineDash(EMPTY_DASH);
    ctx.lineDashOffset = 0;
    if (tickCount > 0) {
      ctx.globalAlpha = Math.min(0.9, 2 * d.intensity * bright);
      ctx.fillStyle = s.tickStr;
      ctx.beginPath();
      for (let i = 0; i < tickCount; i++) ctx.rect(tickLo[i * 2] - 1.5, tickLo[i * 2 + 1] - 1.5, 3, 3);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  },
};
const TICK_SCRATCH: number[] = new Array(120).fill(0);
