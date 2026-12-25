/**
 * AppShell - top-level chrome that swaps between the desktop sidebar
 * Layout and the mobile bottom-nav shell based on viewport + the
 * "Force mobile layout" setting.
 *
 * On desktop: delegates to the existing Layout component, which
 * already renders the sidebar + main content + <Outlet />. Untouched
 * behavior - desktop users see the same sidebar they always have.
 *
 * On mobile: hides the sidebar entirely. Renders a minimal shell with
 * a header that just shows the SandCastles wordmark, then <Outlet />
 * full-width with bottom-padding to clear the BottomNav + the iOS home
 * indicator's safe area.
 */
import { useState } from "react"
import { Outlet } from "react-router-dom"
import { Menu } from "../../components/lucide"
import { useIsMobile } from "../../hooks/useIsMobile"
import Layout from "../Layout"
import BottomNav from "./BottomNav"
import MobileNavMenu from "./MobileNavMenu"

export default function AppShell() {
  const isMobile = useIsMobile()
  const [menuOpen, setMenuOpen] = useState(false)

  if (!isMobile) {
    return <Layout />
  }

  return (
    <div className="sc-shell-root min-h-dvh flex flex-col bg-sc-bg overflow-x-hidden">
      <header className="sc-chrome min-h-12 px-4 flex items-center gap-2 border-b border-sc-border bg-sc-bg-raised pt-safe shrink-0">
        {/* Full category menu - every section, so the phone shell never needs
            "Force desktop" to reach a category. */}
        <button onClick={() => setMenuOpen(true)} aria-label="Open menu" className="w-9 h-9 -ml-1 flex items-center justify-center rounded-lg text-sc-muted hover:text-white hover:bg-sc-hover">
          <Menu size={20} />
        </button>
        <span className="text-base font-bold text-white">SandCastles</span>
      </header>
      <MobileNavMenu open={menuOpen} onClose={() => setMenuOpen(false)} />
      <main
        className="sc-glass-panel flex-1 overflow-y-auto overflow-x-hidden px-4 py-4"
        style={{
          // Reserve space for the 56px BottomNav + the iOS home
          // indicator's safe-area inset. Use a calc() so the value
          // stays correct on devices with no home indicator (where
          // env(...) resolves to 0px) AND on devices that do.
          paddingBottom: "calc(env(safe-area-inset-bottom) + 4.5rem)",
        }}
      >
        <Outlet />
      </main>
      <BottomNav />
    </div>
  )
}
