/**
 * useIsMobile - true when the layout should render the mobile UX.
 *
 *   matches              = viewport < 768px
 *   forceMobileLayout    = "Force mobile layout" toggle in Settings
 *   forceDesktopLayout   = "Force desktop layout" toggle in Settings
 *
 * Resolution order (highest priority first):
 *   1. forceMobileLayout = true   → mobile (mobile is the narrower,
 *      more conservative layout, so it always beats a desktop request)
 *   2. forceDesktopLayout = true  → desktop, even on a narrow viewport
 *   3. viewport-based auto-detect (Tailwind `md:` breakpoint, 768px)
 *
 * The breakpoint matches Tailwind's `md:` cutoff so existing `md:`
 * utility classes stay in lockstep with this hook's behavior.
 */
import { useEffect, useState } from "react"
import { useSettings } from "./useSettings"

const MOBILE_BREAKPOINT_PX = 768
// A true phone can't usably render the desktop layout, and the mobile shell now
// has full category access - so Force-desktop is capped here: it's honored on
// tablet/narrow-desktop widths, but a phone always gets the mobile shell.
const PHONE_MAX_PX = 520

function getMatches(px: number): boolean {
  if (typeof window === "undefined") return false
  return window.matchMedia(`(max-width: ${px - 1}px)`).matches
}

export function useIsMobile(): boolean {
  const { forceMobileLayout, forceDesktopLayout } = useSettings()
  const [matches, setMatches] = useState<boolean>(() => getMatches(MOBILE_BREAKPOINT_PX))
  const [isPhone, setIsPhone] = useState<boolean>(() => getMatches(PHONE_MAX_PX))

  useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT_PX - 1}px)`)
    const pql = window.matchMedia(`(max-width: ${PHONE_MAX_PX - 1}px)`)
    const onM = (e: MediaQueryListEvent) => setMatches(e.matches)
    const onP = (e: MediaQueryListEvent) => setIsPhone(e.matches)
    mql.addEventListener("change", onM)
    pql.addEventListener("change", onP)
    // Sync once on mount (SSR-hydration mismatch protection).
    setMatches(mql.matches)
    setIsPhone(pql.matches)
    return () => { mql.removeEventListener("change", onM); pql.removeEventListener("change", onP) }
  }, [])

  if (forceMobileLayout) return true
  // Force-desktop can't override an actual phone (would render everything
  // cramped side-by-side); phones always get the mobile shell.
  if (forceDesktopLayout) return isPhone
  return matches
}

/**
 * useViewportIsMobile - like useIsMobile, but ignores the user's
 * Force-mobile / Force-desktop overrides. Pure hardware/viewport
 * signal. The Settings page uses this to decide which override
 * toggle is relevant to show: wide viewport → "force mobile"
 * (the only useful one), narrow viewport → "force desktop".
 */
export function useViewportIsMobile(): boolean {
  const [matches, setMatches] = useState<boolean>(() => getMatches(MOBILE_BREAKPOINT_PX))

  useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT_PX - 1}px)`)
    const handler = (e: MediaQueryListEvent) => setMatches(e.matches)
    mql.addEventListener("change", handler)
    setMatches(mql.matches)
    return () => mql.removeEventListener("change", handler)
  }, [])

  return matches
}
