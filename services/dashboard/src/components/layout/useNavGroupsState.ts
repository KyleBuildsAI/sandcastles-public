/**
 * Shared open/closed state for the collapsible nav groups. Used by BOTH the
 * desktop sidebar (Layout) and the phone shell's category menu (MobileNavMenu)
 * so the two surfaces honor the same defaults and the same persisted prefs
 * (the "sc_nav_groups" localStorage key).
 *
 * Defaults: every group open except "utilities", which starts collapsed. The
 * defaults are merged UNDER stored prefs so a newly added group still gets its
 * default for existing users, while any explicit user toggle wins. The render
 * gate everywhere is `openGroups[key] !== false`, so a group that should start
 * collapsed must be present as an explicit `false`, absence means open.
 */
import { useState } from "react"

const STORAGE_KEY = "sc_nav_groups"
const COLLAPSED_BY_DEFAULT = new Set(["utilities"])

export default function useNavGroupsState(groups: Array<{ key: string }>) {
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(() => {
    const defaults = Object.fromEntries(groups.map((g) => [g.key, !COLLAPSED_BY_DEFAULT.has(g.key)]))
    try {
      const stored = localStorage.getItem(STORAGE_KEY)
      if (stored) return { ...defaults, ...JSON.parse(stored) }
    } catch { /* ignore */ }
    return defaults
  })

  const toggleGroup = (key: string) => {
    setOpenGroups((prev) => {
      const next = { ...prev, [key]: !prev[key] }
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(next)) } catch { /* ignore */ }
      return next
    })
  }

  return { openGroups, toggleGroup }
}
