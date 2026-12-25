/**
 * SandyInputWave - always-on input level line. Reads micRms from the
 * levelsRef at ~30 Hz, keeps a 64-sample ring buffer, draws a polyline
 * across the strip (newest sample at the right edge). When mic is
 * off (rms stays 0) the line is flat - a clear "Sandy is not hearing
 * anything" signal.
 *
 * Distinct from SandyCircle's ambient sine wave (decorative, always
 * animates). This one moves ONLY with real mic input.
 */
import { useEffect, useRef } from "react"
import type { SandyLevels } from "./useSandyVoice"
import type { SandyThemeTokens } from "./useSandyTheme"

interface Props {
  levelsRef: { readonly current: { levels: SandyLevels } }
  tokens: SandyThemeTokens
  width: number
  height?: number
}

const SAMPLES = 64

export default function SandyInputWave({ levelsRef, tokens, width, height = 36 }: Props) {
  const pathRef = useRef<SVGPolylineElement | null>(null)
  const fillRef = useRef<SVGPolygonElement | null>(null)
  const ringRef = useRef<Float32Array>(new Float32Array(SAMPLES))
  const writeIdxRef = useRef<number>(0)
  const rafRef = useRef<number | null>(null)
  const lastSampleAtRef = useRef<number | null>(null)

  useEffect(() => {
    let cancelled = false
    const SAMPLE_HZ = 30

    const tick = (now: number) => {
      if (cancelled) return
      const last = lastSampleAtRef.current ?? now
      if (now - last >= 1000 / SAMPLE_HZ) {
        ringRef.current[writeIdxRef.current] = levelsRef.current.levels.micRms
        writeIdxRef.current = (writeIdxRef.current + 1) % SAMPLES
        lastSampleAtRef.current = now
      }

      const start = writeIdxRef.current
      const stepX = width / (SAMPLES - 1)
      const midY = height / 2
      const ampMax = height / 2 - 2

      // Build polyline points and polygon (filled mirror underneath).
      let line = ""
      let poly = ""
      for (let i = 0; i < SAMPLES; i++) {
        const idx = (start + i) % SAMPLES
        const v = ringRef.current[idx]
        const x = (i * stepX).toFixed(2)
        const y = (midY - v * ampMax).toFixed(2)
        line += (i === 0 ? "" : " ") + x + "," + y
      }
      // Symmetric fill: same x going back, mirror y across midY.
      const mirror: string[] = []
      for (let i = SAMPLES - 1; i >= 0; i--) {
        const idx = (start + i) % SAMPLES
        const v = ringRef.current[idx]
        const x = (i * stepX).toFixed(2)
        const y = (midY + v * ampMax).toFixed(2)
        mirror.push(x + "," + y)
      }
      poly = line + " " + mirror.join(" ")

      pathRef.current?.setAttribute("points", line)
      fillRef.current?.setAttribute("points", poly)
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
    return () => {
      cancelled = true
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    }
  }, [height, levelsRef, width])

  return (
    <svg
      aria-hidden="true"
      role="img"
      aria-label="Mic input level"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      style={{ display: "block", pointerEvents: "none" }}
    >
      {/* Soft fill under the line */}
      <polygon ref={fillRef} points="" fill={tokens.glow} opacity="0.18" />
      {/* Crisp center line on top */}
      <polyline
        ref={pathRef}
        points=""
        fill="none"
        stroke={tokens.glow}
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        opacity="0.95"
      />
      {/* Static guide line at midpoint so a flat 0-rms line is still visible */}
      <line
        x1="0"
        x2={width}
        y1={height / 2}
        y2={height / 2}
        stroke={tokens.ring}
        strokeWidth="0.5"
        opacity="0.35"
      />
    </svg>
  )
}
