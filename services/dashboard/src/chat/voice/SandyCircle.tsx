/**
 * SandyCircle - the live visual core of the Sandy overlay.
 *
 * Now a DISPATCHER over four genuinely distinct, premium, audio-reactive
 * styles (selectable in the Sandy menu, persisted, live-swappable):
 *
 *   liquid-orb     - volumetric glowing sphere with swirling inner plasma
 *                    (DOM + layered gradients + blur; GPU transforms).
 *   aurora-flow    - soft morphing fluid-gradient blob that breathes
 *                    (DOM + blurred radial blobs; mix-blend screen).
 *   spectrum-ring  - audio-reactive frequency ring around a bright core
 *                    (canvas; radial bars + sweep).
 *   particle-field - a sphere of drifting points that gather with speech
 *                    (canvas; projected rotating point cloud, additive).
 *
 * Every style is driven by the SAME inputs:
 *   - state  → which behavior (idle breathing / listening / speaking /
 *              thinking / connecting)
 *   - levelsRef.current.levels.{micRms,playbackLevel} → live amplitude
 *   - tokens (theme) → gold/blue accent, glow, core, ring
 *
 * 60fps, GPU-friendly (transform/opacity/filter or canvas), no new deps,
 * no asset files. Root paints pointer-events:none so the ancestor
 * <button> always receives the tap, and the stop glyph + captions still
 * overlay correctly.
 */
import { useEffect, useRef } from "react"
import type { SandyVoiceState, SandyLevels } from "./useSandyVoice"
import type { SandyThemeTokens } from "./useSandyTheme"

export type SandyCircleStyle = "liquid-orb" | "aurora-flow" | "spectrum-ring" | "particle-field"

// Only Aurora Flow is offered in the menu (per product decision). The other
// styles' render paths below stay intact so any legacy stored value still
// renders, but they're no longer selectable.
export const CIRCLE_STYLES: ReadonlyArray<{ id: SandyCircleStyle; label: string; desc: string }> = [
  { id: "aurora-flow",    label: "Aurora Flow",    desc: "Soft morphing fluid-gradient blob that breathes." },
]

interface Props {
  state: SandyVoiceState
  levelsRef: { readonly current: { levels: SandyLevels } }
  tokens: SandyThemeTokens
  /** Size in CSS pixels (square). */
  size: number
  /** Which visual style to render. */
  variant?: SandyCircleStyle
}

// ─── Shared drive model ──────────────────────────────────────────────
// Maps the voice state + live levels to a 0..1 "energy". Smoothed by the
// caller each frame so spikes ease in/out instead of snapping.
function targetLevel(state: SandyVoiceState, lv: SandyLevels): number {
  switch (state) {
    case "listening": return Math.min(1, lv.micRms * 3.2)
    case "speaking":  return Math.min(1, lv.playbackLevel * 1.25)
    case "thinking":  return 0.42          // steady mid pulse (no input)
    case "connecting": return 0.3
    default:           return 0            // idle → pure breathing
  }
}
function breathPeriod(state: SandyVoiceState): number {
  if (state === "thinking" || state === "connecting") return 2.8
  if (state === "idle") return 6
  return 4
}
function hexToRgba(hex: string, a: number): string {
  const h = (hex || "").replace("#", "")
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h
  const n = parseInt(full.slice(0, 6), 16)
  if (Number.isNaN(n)) return hex || `rgba(255,255,255,${a})`
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`
}

export default function SandyCircle({ state, levelsRef, tokens, size, variant = "liquid-orb" }: Props) {
  // key={variant} guarantees a clean unmount/mount on live swap so each
  // style's own rAF + canvas init starts fresh and the old one cleans up.
  switch (variant) {
    case "aurora-flow":    return <AuroraFlow    key="af" state={state} levelsRef={levelsRef} tokens={tokens} size={size} />
    case "spectrum-ring":  return <SpectrumRing  key="sr" state={state} levelsRef={levelsRef} tokens={tokens} size={size} />
    case "particle-field": return <ParticleField key="pf" state={state} levelsRef={levelsRef} tokens={tokens} size={size} />
    case "liquid-orb":
    default:               return <LiquidOrb     key="lo" state={state} levelsRef={levelsRef} tokens={tokens} size={size} />
  }
}

type StyleProps = Omit<Props, "variant">

// ─── 1. Liquid Orb (DOM + CSS) ───────────────────────────────────────
function LiquidOrb({ state, levelsRef, tokens, size }: StyleProps) {
  const root = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    let cancelled = false
    let e = 0, spin1 = 0, spin2 = 0, last = performance.now()
    const start = last
    const tick = (now: number) => {
      if (cancelled) return
      const dt = Math.min(0.05, (now - last) / 1000); last = now
      const t = (now - start) / 1000
      const lv = levelsRef.current.levels
      e += (targetLevel(state, lv) - e) * 0.12
      const breath = 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / breathPeriod(state))
      const think = state === "thinking" || state === "connecting"
      spin1 += dt * (8 + e * 55 + (think ? 26 : 0))
      spin2 -= dt * (6 + e * 42 + (think ? 18 : 0))
      const el = root.current
      if (el) {
        el.style.setProperty("--e", e.toFixed(4))
        el.style.setProperty("--breath", breath.toFixed(4))
        el.style.setProperty("--spin1", spin1.toFixed(2) + "deg")
        el.style.setProperty("--spin2", spin2.toFixed(2) + "deg")
      }
      requestAnimationFrame(tick)
    }
    const id = requestAnimationFrame(tick)
    return () => { cancelled = true; cancelAnimationFrame(id) }
  }, [levelsRef, state])

  return (
    <div
      ref={root}
      data-state={state}
      aria-hidden="true"
      className="sandy-lo"
      style={{
        width: size, height: size, pointerEvents: "none",
        ["--acc" as string]: tokens.accent, ["--glow" as string]: tokens.glow, ["--core" as string]: tokens.core,
      }}
    >
      <style>{`
        .sandy-lo { position: relative; display: grid; place-items: center; }
        .sandy-lo > * { position: absolute; border-radius: 50%; will-change: transform, opacity, filter; }
        .sandy-lo-bloom { width: 100%; height: 100%;
          background: radial-gradient(circle, var(--glow) 0%, transparent 62%);
          filter: blur(10px);
          opacity: calc(0.22 + var(--e) * 0.55);
          transform: scale(calc(0.86 + var(--e) * 0.28 + var(--breath) * 0.05)); }
        .sandy-lo-sphere { width: 62%; height: 62%; overflow: hidden;
          background: radial-gradient(circle at 36% 30%, var(--core) 0%,
            color-mix(in srgb, var(--acc) 78%, #000) 58%, #06070d 100%);
          box-shadow: inset 0 0 24px rgba(0,0,0,.55), inset 0 -8px 22px rgba(0,0,0,.5);
          transform: scale(calc(1 + var(--e) * 0.07 + var(--breath) * 0.02));
          filter: brightness(calc(0.82 + var(--e) * 0.55)); }
        .sandy-lo-plasma { inset: -28%; mix-blend-mode: screen; filter: blur(11px);
          opacity: calc(0.38 + var(--e) * 0.5); }
        .sandy-lo-p1 { background: conic-gradient(from 0deg, transparent, var(--glow), transparent 40%, var(--acc), transparent 75%, var(--glow), transparent);
          transform: rotate(var(--spin1)); }
        .sandy-lo-p2 { background: conic-gradient(from 90deg, transparent, var(--core), transparent 45%, var(--glow), transparent 80%, var(--core), transparent);
          transform: rotate(var(--spin2)) scale(1.15); }
        .sandy-lo-spec { top: 12%; left: 15%; width: 30%; height: 24%;
          background: radial-gradient(circle, rgba(255,255,255,.85), transparent 70%);
          filter: blur(3px); opacity: calc(0.45 + var(--e) * 0.3); }
        .sandy-lo-rim { width: 63%; height: 63%; background: transparent;
          box-shadow: 0 0 0 1px color-mix(in srgb, var(--acc) 55%, transparent),
                      0 0 28px var(--glow);
          opacity: calc(0.4 + var(--e) * 0.35); }
        .sandy-lo[data-state="thinking"] .sandy-lo-sphere,
        .sandy-lo[data-state="connecting"] .sandy-lo-sphere { filter: brightness(0.78) saturate(1.4); }
        @media (prefers-reduced-motion: reduce) {
          .sandy-lo-p1, .sandy-lo-p2 { transform: none; }
        }
      `}</style>
      <div className="sandy-lo-bloom" />
      <div className="sandy-lo-sphere">
        <div className="sandy-lo-plasma sandy-lo-p1" />
        <div className="sandy-lo-plasma sandy-lo-p2" />
      </div>
      <div className="sandy-lo-spec" />
      <div className="sandy-lo-rim" />
    </div>
  )
}

// ─── 2. Aurora Flow (DOM + CSS) ──────────────────────────────────────
function AuroraFlow({ state, levelsRef, tokens, size }: StyleProps) {
  const root = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    let cancelled = false
    let e = 0, last = performance.now()
    const start = last
    const tick = (now: number) => {
      if (cancelled) return
      last = now
      const t = (now - start) / 1000
      const lv = levelsRef.current.levels
      e += (targetLevel(state, lv) - e) * 0.1
      const breath = 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / breathPeriod(state))
      const el = root.current
      if (el) {
        el.style.setProperty("--e", e.toFixed(4))
        el.style.setProperty("--breath", breath.toFixed(4))
      }
      requestAnimationFrame(tick)
    }
    const id = requestAnimationFrame(tick)
    return () => { cancelled = true; cancelAnimationFrame(id) }
  }, [levelsRef, state])

  return (
    <div
      ref={root}
      data-state={state}
      aria-hidden="true"
      className="sandy-af"
      style={{
        width: size, height: size, pointerEvents: "none",
        ["--acc" as string]: tokens.accent, ["--glow" as string]: tokens.glow, ["--core" as string]: tokens.core,
      }}
    >
      <style>{`
        .sandy-af { position: relative; border-radius: 50%; overflow: hidden;
          /* The blobs use mix-blend-mode + blur; without isolation their
             square compositing bounds leak past the circular clip (a faint
             box at the orb's corner, worst on iOS WebKit). isolate scopes
             the blending to this group; the webkit mask + translateZ force
             the rounded clip onto composited children. */
          isolation: isolate;
          -webkit-mask-image: -webkit-radial-gradient(white, black);
          background: radial-gradient(circle at 50% 50%, #0a0c14 0%, #05060a 100%);
          box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--acc) 28%, transparent),
                      0 0 34px color-mix(in srgb, var(--glow) 60%, transparent);
          transform: scale(calc(1 + var(--e) * 0.05 + var(--breath) * 0.025)) translateZ(0);
          filter: brightness(calc(0.9 + var(--e) * 0.45));
          will-change: transform, filter; }
        .sandy-af-blob { position: absolute; width: 78%; height: 78%; border-radius: 50%;
          filter: blur(17px); mix-blend-mode: screen; will-change: transform;
          opacity: calc(0.5 + var(--e) * 0.4); }
        .sandy-af-b1 { background: radial-gradient(circle, var(--acc) 0%, transparent 60%);
          animation: sandy-af-1 11s ease-in-out infinite; }
        .sandy-af-b2 { background: radial-gradient(circle, var(--glow) 0%, transparent 60%);
          animation: sandy-af-2 14s ease-in-out infinite; }
        .sandy-af-b3 { background: radial-gradient(circle, var(--core) 0%, transparent 55%);
          width: 60%; height: 60%; animation: sandy-af-3 9s ease-in-out infinite; }
        .sandy-af-b4 { background: radial-gradient(circle, #fff 0%, transparent 58%);
          width: 40%; height: 40%; opacity: calc(0.18 + var(--e) * 0.4);
          animation: sandy-af-4 7s ease-in-out infinite; }
        @keyframes sandy-af-1 { 0%,100%{transform:translate(-14%,-10%) scale(1)} 50%{transform:translate(10%,12%) scale(1.18)} }
        @keyframes sandy-af-2 { 0%,100%{transform:translate(12%,-12%) scale(1.1)} 50%{transform:translate(-12%,10%) scale(0.92)} }
        @keyframes sandy-af-3 { 0%,100%{transform:translate(8%,10%) scale(0.9)} 50%{transform:translate(-10%,-8%) scale(1.2)} }
        @keyframes sandy-af-4 { 0%,100%{transform:translate(-6%,6%) scale(1)} 50%{transform:translate(8%,-8%) scale(1.25)} }
        /* thinking/connecting → quicker, more agitated morph */
        .sandy-af[data-state="thinking"] .sandy-af-blob,
        .sandy-af[data-state="connecting"] .sandy-af-blob { animation-duration: 4.5s; }
        /* No hue-rotate here: +12deg pushes the gold palette visibly
           toward green. Match LiquidOrb's treatment (saturation only)
           so the theme color stays consistent across states. */
        .sandy-af[data-state="thinking"], .sandy-af[data-state="connecting"] { filter: brightness(0.95) saturate(1.25); }
        @media (prefers-reduced-motion: reduce) {
          .sandy-af-blob { animation: none; }
        }
        /* Light-mode variant: the dark base + 'screen' blend vanish on a light
           page. Swap to a white base and 'multiply' so the colored blobs read
           as soft tints on white, matching light mode. */
        html[data-sc-mode="light"] .sandy-af {
          background: radial-gradient(circle at 50% 50%, #ffffff 0%, #e9ecf3 100%);
          box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--acc) 34%, transparent),
                      0 0 30px color-mix(in srgb, var(--acc) 26%, transparent);
        }
        html[data-sc-mode="light"] .sandy-af-blob { mix-blend-mode: multiply; opacity: calc(0.5 + var(--e) * 0.35); }
        html[data-sc-mode="light"] .sandy-af-b4 {
          background: radial-gradient(circle, color-mix(in srgb, var(--acc) 55%, #ffffff) 0%, transparent 58%);
        }
      `}</style>
      <div className="sandy-af-blob sandy-af-b1" />
      <div className="sandy-af-blob sandy-af-b2" />
      <div className="sandy-af-blob sandy-af-b3" />
      <div className="sandy-af-blob sandy-af-b4" />
    </div>
  )
}

// ─── 3. Spectrum Ring (canvas) ───────────────────────────────────────
function SpectrumRing({ state, levelsRef, tokens, size }: StyleProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    canvas.width = Math.round(size * dpr); canvas.height = Math.round(size * dpr)
    ctx.scale(dpr, dpr)
    const cx = size / 2, cy = size / 2
    const R = size * 0.34
    const BARS = 72
    let cancelled = false
    let e = 0, sweep = 0, last = performance.now()
    const start = last
    const tick = (now: number) => {
      if (cancelled) return
      const dt = Math.min(0.05, (now - last) / 1000); last = now
      const t = (now - start) / 1000
      const lv = levelsRef.current.levels
      e += (targetLevel(state, lv) - e) * 0.16
      const breath = 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / breathPeriod(state))
      const think = state === "thinking" || state === "connecting"
      sweep += dt * (think ? 3.4 : 0.4)
      ctx.clearRect(0, 0, size, size)
      ctx.globalCompositeOperation = "lighter"
      // Core glow - concentric discs, brighter with energy.
      const coreR = size * (0.15 + e * 0.03 + breath * 0.01)
      for (let k = 4; k >= 1; k--) {
        ctx.beginPath()
        ctx.arc(cx, cy, coreR * (k / 4) * 1.4, 0, Math.PI * 2)
        ctx.fillStyle = hexToRgba(k > 2 ? tokens.core : tokens.glow, (0.06 + e * 0.12) * (k / 4))
        ctx.fill()
      }
      // Reactive radial bars.
      ctx.lineCap = "round"
      for (let i = 0; i < BARS; i++) {
        const ang = (i / BARS) * Math.PI * 2
        const shape = (0.5 + 0.5 * Math.sin(ang * 6 + t * 2.1)) * 0.42
          + (0.5 + 0.5 * Math.sin(ang * 3 - t * 1.3)) * 0.32 + 0.26
        const len = size * (0.015 + (0.03 + e * 0.17) * shape + breath * 0.008)
        const r0 = R - size * 0.01
        const c = Math.cos(ang), s = Math.sin(ang)
        // thinking: a bright sweep highlights bars near the rotating angle.
        let boost = 0
        if (think) {
          const d = Math.abs(((ang - sweep) % (Math.PI * 2) + Math.PI * 3) % (Math.PI * 2) - Math.PI)
          boost = Math.max(0, 1 - d / 0.5) * 0.6
        }
        const alpha = Math.min(1, shape * (0.3 + e * 0.6) + 0.08 + boost)
        ctx.strokeStyle = hexToRgba(boost > 0.1 ? tokens.core : tokens.accent, alpha)
        ctx.lineWidth = size * 0.012
        ctx.beginPath()
        ctx.moveTo(cx + c * r0, cy + s * r0)
        ctx.lineTo(cx + c * (r0 + len), cy + s * (r0 + len))
        ctx.stroke()
      }
      requestAnimationFrame(tick)
    }
    const id = requestAnimationFrame(tick)
    return () => { cancelled = true; cancelAnimationFrame(id) }
  }, [levelsRef, state, tokens, size])

  return <canvas ref={canvasRef} aria-hidden="true" style={{ width: size, height: size, pointerEvents: "none" }} />
}

// ─── 4. Particle Field (canvas) ──────────────────────────────────────
function ParticleField({ state, levelsRef, tokens, size }: StyleProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext("2d")
    if (!ctx) return
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    canvas.width = Math.round(size * dpr); canvas.height = Math.round(size * dpr)
    ctx.scale(dpr, dpr)
    const cx = size / 2, cy = size / 2
    const R = size * 0.36
    const N = 150
    // Even-ish distribution on a sphere (golden-spiral) + small jitter.
    const pts: { phi: number; theta: number; j: number }[] = []
    for (let i = 0; i < N; i++) {
      const y = 1 - (i / (N - 1)) * 2
      const phi = Math.acos(y)
      const theta = (Math.PI * (3 - Math.sqrt(5))) * i
      pts.push({ phi, theta, j: Math.random() * Math.PI * 2 })
    }
    let cancelled = false
    let e = 0, rot = 0, last = performance.now()
    const start = last
    const tick = (now: number) => {
      if (cancelled) return
      const dt = Math.min(0.05, (now - last) / 1000); last = now
      const t = (now - start) / 1000
      const lv = levelsRef.current.levels
      e += (targetLevel(state, lv) - e) * 0.14
      const breath = 0.5 + 0.5 * Math.sin((2 * Math.PI * t) / breathPeriod(state))
      const think = state === "thinking" || state === "connecting"
      rot += dt * (0.18 + e * 1.3 + (think ? 0.9 : 0))
      ctx.clearRect(0, 0, size, size)
      ctx.globalCompositeOperation = "lighter"
      // Core glow.
      for (let k = 3; k >= 1; k--) {
        ctx.beginPath(); ctx.arc(cx, cy, size * 0.1 * (k / 3) * (1 + e * 0.4), 0, Math.PI * 2)
        ctx.fillStyle = hexToRgba(tokens.glow, (0.05 + e * 0.12) * (k / 3)); ctx.fill()
      }
      // Energized → particles gather inward + brighten; idle → calm shell.
      const shell = R * (1 - e * 0.26 + breath * 0.02)
      for (const p of pts) {
        const th = p.theta + rot
        const sinPhi = Math.sin(p.phi)
        const x = sinPhi * Math.cos(th)
        const y = Math.cos(p.phi)
        const z = sinPhi * Math.sin(th)
        const jitter = (think ? 0.05 : 0.02) * Math.sin(t * 2 + p.j)
        const px = cx + x * shell * (1 + jitter)
        const py = cy + y * shell * (1 + jitter)
        const depth = (z + 1) / 2 // 0 back → 1 front
        const rad = 0.5 + depth * 1.7 + e * 1.3
        const alpha = (0.12 + depth * 0.5) * (0.45 + e * 0.7)
        ctx.beginPath(); ctx.arc(px, py, rad, 0, Math.PI * 2)
        ctx.fillStyle = hexToRgba(depth > 0.6 ? tokens.core : tokens.accent, alpha)
        ctx.fill()
      }
      requestAnimationFrame(tick)
    }
    const id = requestAnimationFrame(tick)
    return () => { cancelled = true; cancelAnimationFrame(id) }
  }, [levelsRef, state, tokens, size])

  return <canvas ref={canvasRef} aria-hidden="true" style={{ width: size, height: size, pointerEvents: "none" }} />
}
