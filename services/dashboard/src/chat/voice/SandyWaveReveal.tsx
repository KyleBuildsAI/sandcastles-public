/**
 * SandyWaveReveal - FULL-SCREEN ocean wave reveal overlay.
 *
 * Replaces the old panel-scoped wave (a 64px band clipped inside the
 * artifact's max-w-2xl box, barely visible). This layer covers the
 * ENTIRE Sandy overlay: a translucent, accent-tinted body of water
 * crests in from above the top, sweeps DOWN to the bottom edge
 * (Phase 1, ~0→48%), then rolls back UP off the top (Phase 2,
 * ~48→100%), revealing the freshly-arrived visual artifact behind it.
 *
 * Rendering: pure SVG + CSS keyframes. NO new dep, NO animation
 * library, NO image/audio asset. Three stacked layers give parallax
 * depth - each is a 130vh SVG whose fill sits above a sinusoidal
 * crest; translateY sweeps the crest from above the viewport (hidden)
 * down to the bottom edge (full cover) and back up. The layers run at
 * slightly different durations / amplitudes / opacities so their
 * crests separate during the sweep (parallax), and the two front
 * layers carry a crisp non-scaling foam highlight along the leading
 * crest.
 *
 * Lifecycle: mounted by SandyOverlay when a new artifactSignature
 * arrives (keyed so it remounts + replays per distinct artifact),
 * self-times the full sweep, then calls onDone so the overlay
 * unmounts it. pointer-events:none throughout - never blocks a tap.
 *
 * z-index 55: above the overlay body content (auto), below the menu
 * (z-60) so opening the menu mid-sweep is never obscured. Sound is
 * synthesized separately in SandyOverlay (playOceanWave) so it can be
 * toggled / gated by prefers-reduced-motion independently.
 *
 * prefers-reduced-motion: SandyOverlay skips mounting this entirely
 * (and skips the sound) - the artifact's own quiet fade-in covers the
 * reveal. The @media guard below is a belt-and-suspenders no-op hide
 * in case it is ever mounted under reduced-motion.
 */
import { useEffect, useState } from "react"

interface Props {
  /** Called once the full sweep (longest layer) has finished so the
   *  parent can unmount this overlay. */
  onDone: () => void
  /** Sweep speed multiplier (1 = default 2 s sweep; 2 = twice as
   *  fast). Operator-tunable from the menu's Wave reveal controls. */
  speed?: number
  /** Water color override (any CSS color). Empty/undefined = the
   *  theme accent (var(--sandy-accent)), the historical default. */
  color?: string
}

// Longest layer is 2.0s at speed 1; give the recede a few ms of
// headroom before we unmount so the final frame paints.
const BASE_TOTAL_MS = 2080

type Layer = {
  cls: "a" | "b" | "c"
  /** vertical gradient opacity at top (deep water) → near the crest. */
  gradTop: number
  gradBot: number
  /** whole-layer opacity (back layers dimmer = farther). */
  opacity: number
  /** base sweep duration at speed 1 (scaled by the speed prop). */
  durS: number
  /** crest path: fill spans everything ABOVE the wavy line, then the
   *  box (right edge → top → left edge) closes it. */
  path: string
  /** foam highlight along the leading crest (front two layers only). */
  foam: null | { stroke: string; opacity: number; width: number }
}

const LAYERS: Layer[] = [
  {
    cls: "a", gradTop: 0.12, gradBot: 0.3, opacity: 0.42, durS: 2.0, foam: null,
    path: "M0,1010 C 260,955 520,1065 780,1008 S 1240,952 1440,1006 L1440,0 L0,0 Z",
  },
  {
    cls: "b", gradTop: 0.16, gradBot: 0.42, opacity: 0.6, durS: 1.85,
    foam: { stroke: "rgba(255,255,255,0.85)", opacity: 0.35, width: 3 },
    path: "M0,1000 C 240,940 480,1060 720,1000 S 1200,940 1440,1000 L1440,0 L0,0 Z",
  },
  {
    cls: "c", gradTop: 0.22, gradBot: 0.55, opacity: 0.82, durS: 1.7,
    foam: { stroke: "color-mix(in srgb, var(--sandy-wave-color) 30%, #ffffff)", opacity: 0.8, width: 5 },
    path: "M0,995 C 220,1055 460,935 700,1002 S 1180,1062 1440,996 L1440,0 L0,0 Z",
  },
]

export default function SandyWaveReveal({ onDone, speed = 1, color }: Props) {
  // Clamp: below 0.25× the sweep hangs on screen; above 3× it strobes.
  const rate = Math.min(3, Math.max(0.25, speed))
  useEffect(() => {
    const id = window.setTimeout(onDone, BASE_TOTAL_MS / rate)
    return () => window.clearTimeout(id)
  }, [onDone, rate])

  // Unique, SVG-safe id suffix (stable per instance) so a brief overlap
  // during a rapid re-fire remount never collides on gradient ids.
  const [uid] = useState(() => Math.random().toString(36).slice(2, 9))

  return (
    <div
      className="sandy-fswave-root"
      aria-hidden="true"
      // The water color flows through one CSS var so a menu override
      // recolors gradients + foam together; default = the SandCastles system
      // accent (--color-sc-accent) so the wave matches the app's theme.
      style={{ ["--sandy-wave-color" as string]: color || "var(--color-sc-accent)" }}
    >
      <style>{`
        .sandy-fswave-root {
          position: absolute;
          inset: 0;
          overflow: hidden;
          pointer-events: none;
          z-index: 55;
        }
        .sandy-fswave-layer {
          position: absolute;
          left: 0;
          right: 0;
          top: 0;
          width: 100%;
          height: 130vh;
          will-change: transform;
        }
        /* Deep-water extension ABOVE each layer. At full cover the
           front layers peak with their top edge at/below the viewport
           top (translateY 0 / +2vh), which used to expose a lighter
           band + a hard edge along the very top of the page. The strip
           continues the layer's top-gradient tint (same effective
           alpha: layer opacity × top-stop opacity via --fswave-top),
           so the water reads as extending past the screen. */
        .sandy-fswave-layer::before {
          content: "";
          position: absolute;
          bottom: 100%;
          left: 0;
          right: 0;
          height: 60vh;
          background: var(--sandy-wave-color);
          opacity: var(--fswave-top, 0.15);
        }
        .sandy-fswave-layer > svg { display: block; width: 100%; height: 100%; }
        /* Each layer sweeps from fully above the viewport (crest hidden)
           DOWN to the bottom edge (full cover) and back UP. Eased in
           both directions (not linear) via per-segment timing fns. The
           slightly different durations + peak offsets separate the
           crests during the sweep for a parallax feel. */
        .sandy-fswave-a { animation: sandy-fswave-a 2.0s both; }
        .sandy-fswave-b { animation: sandy-fswave-b 1.85s both; }
        .sandy-fswave-c { animation: sandy-fswave-c 1.7s both; }
        @keyframes sandy-fswave-a {
          0%   { transform: translateY(-130vh); animation-timing-function: cubic-bezier(.42,0,.2,1); }
          46%  { transform: translateY(-4vh);  animation-timing-function: cubic-bezier(.8,0,.55,1); }
          100% { transform: translateY(-130vh); }
        }
        @keyframes sandy-fswave-b {
          0%   { transform: translateY(-130vh); animation-timing-function: cubic-bezier(.42,0,.2,1); }
          48%  { transform: translateY(0);     animation-timing-function: cubic-bezier(.8,0,.55,1); }
          100% { transform: translateY(-130vh); }
        }
        @keyframes sandy-fswave-c {
          0%   { transform: translateY(-130vh); animation-timing-function: cubic-bezier(.42,0,.2,1); }
          50%  { transform: translateY(2vh);   animation-timing-function: cubic-bezier(.8,0,.55,1); }
          100% { transform: translateY(-130vh); }
        }
        @media (prefers-reduced-motion: reduce) {
          .sandy-fswave-layer { animation: none !important; opacity: 0 !important; }
        }
      `}</style>
      {LAYERS.map((L) => {
        const gradId = `wave-${uid}-${L.cls}`
        // Foam traces only the wavy crest, not the closing box edges.
        const crestOnly = L.path.split(" L1440,0")[0]
        return (
          <div
            key={L.cls}
            className={`sandy-fswave-layer sandy-fswave-${L.cls}`}
            // Inline animation-duration (longhand) wins over the class
            // shorthand's duration, scaling the sweep to the speed knob.
            style={{
              opacity: L.opacity,
              animationDuration: `${(L.durS / rate).toFixed(3)}s`,
              ["--fswave-top" as string]: String(L.gradTop),
            }}
          >
            <svg viewBox="0 0 1440 1300" preserveAspectRatio="none">
              <defs>
                <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="var(--sandy-wave-color)" stopOpacity={L.gradTop} />
                  <stop offset="78%" stopColor="var(--sandy-wave-color)" stopOpacity={L.gradBot} />
                  <stop offset="100%" stopColor="var(--sandy-wave-color)" stopOpacity={L.gradBot} />
                </linearGradient>
              </defs>
              <path d={L.path} fill={`url(#${gradId})`} />
              {L.foam ? (
                <path
                  d={crestOnly}
                  fill="none"
                  stroke={L.foam.stroke}
                  strokeOpacity={L.foam.opacity}
                  strokeWidth={L.foam.width}
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
            </svg>
          </div>
        )
      })}
    </div>
  )
}
