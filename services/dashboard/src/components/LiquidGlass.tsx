import { useEffect } from "react"
import { useSettings } from "../hooks/useSettings"
import { applyLiquidGlass } from "../lib/liquidGlass"

/**
 * LiquidGlass - mounts once at app root. Two jobs:
 *   1. Apply the current liquid-glass settings to :root whenever they change
 *      (initTheme applies them pre-paint; this keeps them live).
 *   2. Host the inline SVG feDisplacementMap filter that index.css references
 *      from the chrome's backdrop-filter for the "liquid" edge refraction.
 *
 * The filter is static (a frozen ripple) - cheap and CSP-safe. The blur +
 * saturate half of the effect works even where an SVG-in-backdrop-filter is
 * unsupported, so the glass degrades gracefully to plain frosted glass.
 */
export default function LiquidGlass() {
  const { liquidGlass } = useSettings()

  useEffect(() => {
    applyLiquidGlass(liquidGlass)
  }, [liquidGlass])

  return (
    <svg
      aria-hidden="true"
      width="0"
      height="0"
      style={{ position: "absolute", width: 0, height: 0, pointerEvents: "none" }}
    >
      <defs>
        {/* Refraction map for the glass edges. feTurbulence generates a
            noise field; feDisplacementMap warps the backdrop by it so the
            animation behind the chrome bends like it's seen through glass. */}
        <filter id="sc-liquid-glass" x="-20%" y="-20%" width="140%" height="140%" colorInterpolationFilters="sRGB">
          <feTurbulence type="fractalNoise" baseFrequency="0.013 0.017" numOctaves={2} seed={7} result="noise" />
          <feGaussianBlur in="noise" stdDeviation="1.1" result="softNoise" />
          <feDisplacementMap in="SourceGraphic" in2="softNoise" scale="16" xChannelSelector="R" yChannelSelector="G" />
        </filter>
      </defs>
    </svg>
  )
}
