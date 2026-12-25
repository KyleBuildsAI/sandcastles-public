/**
 * MobileNavMenu - a full-page category overlay for the mobile shell (AppShell).
 *
 * Gives the phone shell access to EVERY category (the same top items + grouped
 * sections + bottom items the desktop sidebar shows), so users no longer need
 * "Force desktop" just to reach a category. Opaque, full-screen, closes on
 * navigation. Pages themselves keep their proper mobile layouts.
 *
 * Groups are collapsible with the same defaults and persisted prefs as the
 * desktop sidebar (see layout/useNavGroupsState): Utilities starts collapsed.
 */
import { useEffect } from "react"
import { NavLink, useLocation } from "react-router-dom"
import { X, ChevronDown, ChevronRight } from "../../components/lucide"
import { topItems, navGroups, bottomItems } from "../Layout"
import useNavGroupsState from "./useNavGroupsState"

export default function MobileNavMenu({ open, onClose }: { open: boolean; onClose: () => void }) {
  const location = useLocation()
  // Same collapsible-group state as the desktop sidebar (shared defaults +
  // persisted prefs), so Utilities starts collapsed here too.
  const { openGroups, toggleGroup } = useNavGroupsState(navGroups)
  useEffect(() => { onClose() }, [location.pathname]) // close after navigating
  if (!open) return null

  const linkCls = ({ isActive }: { isActive: boolean }) =>
    `flex items-center gap-3 px-4 py-3 text-[15px] ${isActive ? "text-sc-accent bg-sc-accent/10 font-medium" : "text-sc-text hover:bg-sc-hover"}`

  return (
    <div className="fixed inset-0 z-[60] bg-sc-bg-raised flex flex-col overflow-y-auto" role="dialog" aria-label="Menu">
      <div className="flex items-center min-h-14 pt-safe px-4 border-b border-sc-border shrink-0 sticky top-0 bg-sc-bg-raised">
        <span className="text-lg font-bold text-white">SandCastles</span>
        <button onClick={onClose} aria-label="Close menu" className="ml-auto w-9 h-9 flex items-center justify-center rounded-lg text-sc-muted hover:text-white hover:bg-sc-hover">
          <X size={20} />
        </button>
      </div>
      <nav className="flex-1 py-2 pb-[calc(env(safe-area-inset-bottom)+1rem)]">
        {topItems.map((it) => {
          const Icon = it.icon
          return (
            <NavLink key={it.to} to={it.to} end={it.to === "/"} onClick={onClose} className={linkCls}>
              <Icon size={19} className="shrink-0" /> {it.label}
            </NavLink>
          )
        })}
        {navGroups.map((g) => {
          const groupOpen = openGroups[g.key] !== false
          return (
            <div key={g.key}>
              <button
                onClick={() => toggleGroup(g.key)}
                aria-expanded={groupOpen}
                className="w-full flex items-center justify-between px-4 pt-4 pb-1 text-[10px] font-semibold uppercase tracking-wider text-sc-meta hover:text-sc-muted transition-colors"
              >
                <span>{g.label}</span>
                {groupOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </button>
              {groupOpen && g.items.map((it) => {
                const Icon = it.icon
                return (
                  <NavLink key={it.to} to={it.to} onClick={onClose} className={linkCls}>
                    <Icon size={19} className="shrink-0" /> {it.label}
                  </NavLink>
                )
              })}
            </div>
          )
        })}
        <div className="border-t border-sc-border mt-3 pt-2">
          {bottomItems.map((it) => {
            const Icon = it.icon
            return (
              <NavLink key={it.to} to={it.to} onClick={onClose} className={linkCls}>
                <Icon size={19} className="shrink-0" /> {it.label}
              </NavLink>
            )
          })}
        </div>
      </nav>
    </div>
  )
}
