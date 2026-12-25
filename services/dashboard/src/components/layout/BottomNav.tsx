/**
 * Mobile bottom-tab navigation. Four tabs tuned for what's actually
 * useful on a phone: Chat, Voice, Scheduled Tasks, Widgets. Each tab is
 * wrapped in NavLink so the router's active-state class kicks in for free.
 *
 * SOLID by design: this bar is intentionally opaque (bg-sc-bg, no
 * `sc-chrome`, no backdrop-blur) so the animated scene background never
 * bleeds through the buttons. Do not add glass/transparency here.
 *
 * Safe-area-aware: a trimmed safe-area inset (raw env(safe-area-inset-
 * bottom) minus ~1rem, since the tabs' own padding already cushions the
 * home indicator) keeps the tabs clear of the indicator without leaving a
 * big empty gap beneath the labels.
 */
import { NavLink } from "react-router-dom"
import { ChatIcon, VoiceIcon, SchedulesIcon, WidgetsIcon } from "../icons"
import { cn } from "../../lib/utils"

const TABS = [
  { to: "/chat",      label: "Chat",      icon: ChatIcon,      end: true },
  { to: "/voice",     label: "Voice",     icon: VoiceIcon,     end: false },
  { to: "/schedules", label: "Scheduled", icon: SchedulesIcon, end: false },
  { to: "/widgets",   label: "Widgets",   icon: WidgetsIcon,   end: false },
] as const

export default function BottomNav() {
  return (
    <nav
      className={cn(
        "fixed inset-x-0 bottom-0 z-50",
        // Solid, opaque bar — no sc-chrome, no backdrop-blur — so the
        // scene background can't bleed into the tabs.
        "border-t border-sc-border bg-sc-bg",
      )}
      // The tabs' own bottom padding already cushions the home indicator,
      // so we shave ~1rem off the raw safe-area inset instead of the full
      // pb-safe — otherwise it leaves a big empty gap under the labels on
      // notched phones. Floor keeps a small cushion on non-notched devices.
      style={{ paddingBottom: "max(0.25rem, calc(env(safe-area-inset-bottom) - 1rem))" }}
      aria-label="Primary"
    >
      <ul className="grid grid-cols-4">
        {TABS.map(({ to, label, icon: Icon, end }) => (
          <li key={to}>
            <NavLink
              to={to}
              end={end}
              className={({ isActive }) =>
                cn(
                  "flex flex-col items-center justify-center gap-1 py-2 text-xs font-medium",
                  "min-h-[58px] active:bg-sc-elevated/60 transition-colors",
                  isActive ? "text-sc-accent" : "text-sc-muted",
                )
              }
            >
              <Icon className="h-7 w-7" aria-hidden />
              <span>{label}</span>
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  )
}
