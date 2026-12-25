import type { BackgroundEngine, DrawContext, EngineParams } from "../types";
import { mixRgb, rgbaStr } from "../palette";
import { makeCanvas, hash01 } from "./sprites";

const num = (p: EngineParams, k: string, d: number) => (typeof p[k] === "number" ? (p[k] as number) : d);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const TAU = Math.PI * 2;
const RINGS = 4;
const ANCHORS = 3;
const smooth = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/* ============================ agent-pings ============================ */
// Three soft anchor glows near the edges stand in for the Brain, Builder,
// and Advisor agents; each occasionally emits one thin expanding ring that
// fades as it grows - a calm ops heartbeat. Rings are a 4-slot preallocated
// pool; the anchor swells briefly at each emission. Idle, it reads as pure
// decoration: no labels, no icons, nothing demands attention.

// External hook: a future agent-event bus can call pingAgent(0|1|2) and the
// active renderer will emit through the same path as the idle scheduler
// (pool cap applies; dropped silently when full).
const pendingPings: number[] = [];
export function pingAgent(agent: 0 | 1 | 2): void {
  if (pendingPings.length < 8) pendingPings.push(agent);
}

interface PingState {
  ax: Float32Array; ay: Float32Array; pulseT: Float32Array; nextPingIn: Float32Array;
  ringActive: Uint8Array; ringAgent: Uint8Array; ringAge: Float32Array; ringLife: Float32Array;
  ringSpeed: Float32Array; ringR0: Float32Array;
  glowSize: number;
  sprites: HTMLCanvasElement[];
  ringStrs: string[];
  rng: number;
  w: number; h: number;
}

function emit(s: PingState, agent: number): void {
  for (let r = 0; r < RINGS; r++) {
    if (!s.ringActive[r]) {
      s.ringActive[r] = 1;
      s.ringAgent[r] = agent;
      s.ringAge[r] = 0;
      s.ringLife[r] = lerp(5.5, 6.5, hash01(++s.rng));
      s.ringSpeed[r] = lerp(10, 14, hash01(++s.rng));
      s.ringR0[r] = lerp(12, 18, hash01(++s.rng));
      s.pulseT[agent] = 0;
      return;
    }
  }
  // Pool full: drop silently.
}

export const agentPings: BackgroundEngine = {
  key: "agent-pings",
  name: "Agent Pings",
  blurb: "Three quiet agent glows sending out slow expanding rings, a calm heartbeat.",
  paramSchema: [
    { name: "cadence", type: "number", min: 0, max: 1, step: 0.05, default: 0.5, label: "Ping rate" },
    { name: "glow", type: "number", min: 0.6, max: 1.4, step: 0.05, default: 1, label: "Glow size" },
    { name: "presence", type: "number", min: 0, max: 1, step: 0.05, default: 0.6, label: "Presence" },
  ],
  init(w, h, p, pal) {
    const ax = new Float32Array(ANCHORS), ay = new Float32Array(ANCHORS);
    ax[0] = lerp(0.1, 0.16, hash01(11)) * w; ay[0] = lerp(0.14, 0.22, hash01(13)) * h;
    ax[1] = lerp(0.84, 0.9, hash01(17)) * w; ay[1] = lerp(0.3, 0.42, hash01(19)) * h;
    ax[2] = lerp(0.18, 0.28, hash01(23)) * w; ay[2] = lerp(0.8, 0.88, hash01(29)) * h;
    const families: [number, number, number][] = [
      mixRgb(pal.rgb.accent, pal.rgb.bg, 0.2) as [number, number, number],
      mixRgb(mixRgb(pal.rgb.accent, pal.rgb.text, 0.4), pal.rgb.bg, 0.2) as [number, number, number],
      mixRgb(pal.rgb.muted, pal.rgb.bg, 0.2) as [number, number, number],
    ];
    const sprites = families.map((rgb) => {
      const c = makeCanvas(128, 128);
      const g = c.getContext("2d")!;
      const grad = g.createRadialGradient(64, 64, 0, 64, 64, 60);
      grad.addColorStop(0, rgbaStr(rgb, 1));
      grad.addColorStop(0.5, rgbaStr(rgb, 0.35));
      grad.addColorStop(1, rgbaStr(rgb, 0));
      g.fillStyle = grad;
      g.fillRect(0, 0, 128, 128);
      return c;
    });
    const ringStrs = families.map((rgb) => rgbaStr([rgb[0] | 0, rgb[1] | 0, rgb[2] | 0], 1));
    const s: PingState = {
      ax, ay,
      pulseT: new Float32Array([10, 10, 10]),
      nextPingIn: new Float32Array([lerp(1, 3, hash01(31)), lerp(2, 4, hash01(37)), lerp(3, 6, hash01(41))]),
      ringActive: new Uint8Array(RINGS), ringAgent: new Uint8Array(RINGS),
      ringAge: new Float32Array(RINGS), ringLife: new Float32Array(RINGS),
      ringSpeed: new Float32Array(RINGS), ringR0: new Float32Array(RINGS),
      glowSize: Math.max(36, Math.min(56, 0.055 * Math.min(w, h))) * num(p, "glow", 1),
      sprites, ringStrs,
      rng: 9001,
      w, h,
    };
    // Pre-roll: one mid-expansion Brain ring for the first frame and the
    // reduced-motion static frame.
    emit(s, 0);
    s.ringAge[0] = 0.35 * s.ringLife[0];
    s.pulseT[0] = 10;
    return s as unknown as Record<string, unknown>;
  },
  draw(d: DrawContext) {
    const s = d.state as unknown as PingState;
    const { ctx } = d;
    const dt = Math.min(0.1, d.dt);
    const cadMul = lerp(1.5, 0.6, num(d.params, "cadence", 0.5));
    const presence = num(d.params, "presence", 0.6);
    if (!d.reducedMotion) {
      while (pendingPings.length > 0) emit(s, pendingPings.shift()!);
      for (let a = 0; a < ANCHORS; a++) {
        s.pulseT[a] += dt;
        s.nextPingIn[a] -= dt;
        if (s.nextPingIn[a] <= 0) {
          let free = false;
          for (let r = 0; r < RINGS; r++) if (!s.ringActive[r]) free = true;
          if (free) {
            emit(s, a);
            s.nextPingIn[a] = lerp(6, 12, hash01(++s.rng)) * cadMul;
          }
          // else hold at zero and emit the moment a slot frees.
        }
      }
      for (let r = 0; r < RINGS; r++) {
        if (!s.ringActive[r]) continue;
        s.ringAge[r] += dt;
        if (s.ringAge[r] >= s.ringLife[r]) s.ringActive[r] = 0;
      }
    }
    // Anchor glows, swelling briefly on emission.
    const G = s.glowSize;
    for (let a = 0; a < ANCHORS; a++) {
      const tp = Math.min(1, s.pulseT[a] / 1.5);
      const pulse = smooth(0, 0.1, tp) * (1 - smooth(0.1, 1, tp));
      ctx.globalAlpha = Math.min(0.5, 0.38 * d.intensity * 2.2 * presence) * (1 + 0.5 * pulse);
      ctx.drawImage(s.sprites[a], s.ax[a] - G, s.ay[a] - G, 2 * G, 2 * G);
    }
    // Rings: thin expanding arcs fading as they grow.
    ctx.lineWidth = 2;
    for (let r = 0; r < RINGS; r++) {
      if (!s.ringActive[r]) continue;
      const u = s.ringAge[r] / s.ringLife[r];
      const env = smooth(0, 0.08, u) * (1 - smooth(0.12, 1, u));
      if (env <= 0.004) continue;
      const agent = s.ringAgent[r];
      ctx.globalAlpha = Math.min(0.6, 0.5 * d.intensity * 2.2 * presence) * env;
      ctx.strokeStyle = s.ringStrs[agent];
      ctx.beginPath();
      ctx.arc(s.ax[agent], s.ay[agent], s.ringR0[r] + s.ringSpeed[r] * s.ringAge[r], 0, TAU);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  },
};
