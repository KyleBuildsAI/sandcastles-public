import { useState, useEffect, useRef } from "react"
import { createPortal } from "react-dom"
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom"
import { useQuery } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { useViewportIsMobile } from "../hooks/useIsMobile"
import useNavGroupsState from "./layout/useNavGroupsState"
import ProfileDialog from "./ProfileDialog"
import ShortcutsMenu from "./ShortcutsMenu"
import FeedbackButton from "./FeedbackButton"
import { SANDY_ENABLED } from "./sandy/sandyFlag"
import {
  HomeIcon, EvolutionIcon, DeepResearchIcon, DeepThoughtIcon, CodeIcon, HeartbeatIcon, ChannelsIcon, BrowserIcon, ChatIcon, LibraryIcon, VoiceIcon, TerminalIcon, DocsIcon,
  TasksIcon, KanbanIcon, ProjectsIcon, CuratorIcon, SchedulesIcon, WorkflowIcon, LoopsIcon, WidgetsIcon, AppsIcon, DrawIcon, CanvasIcon, DesignIcon, HeadhunterIcon,
  AssistantsIcon, AgentIcon, MultiAgentIcon, SandIcon, SkillsIcon, ToolsIcon, MemoryIcon,
  ModelIcon, ModelApiIcon, McpIcon, IntegrationsIcon, RoutingIcon,
  CostIcon, WalletIcon, ObservabilityIcon, SecurityIcon, MetaHarnessIcon, AlertsIcon, DeadLetterIcon, TuneIcon,
  AiIcon, AutoSkillIcon, ExperimentIcon, SettingsIcon,
  CollapseIcon, ExpandIcon, MenuIcon, CloseIcon, NotificationIcon, ChevronDownIcon, ChevronRightIcon,
  type IconType,
} from "./icons"
import { Search } from "../components/lucide"

interface Profile { username: string; avatar_url: string | null }

interface WalletAlert {
  id: string; severity: "info" | "warning" | "low" | "critical" | "error"
  title: string; message: string; is_read: boolean; created_at: string
  provider_name: string | null; account_label: string | null
}

/**
 * Wallet Guard notification bell. Polls /v1/wallet-alerts every 30s,
 * shows the unread count as a badge, and opens a dropdown with the
 * recent feed. Single-source-of-truth for the in-app notification
 * UI - Wallet Guard's reconciliation + threshold + auto-pause
 * flows write into this same feed via wallet_alerts.
 */
function NotificationBell() {
  const [open, setOpen] = useState(false)
  const btnRef = useRef<HTMLButtonElement>(null)
  // Anchor coords for the portaled dropdown (fixed, viewport-relative).
  const [coords, setCoords] = useState<{ top: number; right: number }>({ top: 56, right: 12 })
  const { data, refetch } = useQuery({
    queryKey: ["wallet-alerts"],
    queryFn: () => apiFetch<{ alerts: WalletAlert[]; unread_count: number }>("/v1/wallet-alerts?limit=20"),
    refetchInterval: 30_000,
  })
  const alerts = data?.alerts ?? []
  const unread = data?.unread_count ?? 0

  const tone: Record<WalletAlert["severity"], string> = {
    info: "text-sc-accent",
    warning: "text-amber-300",
    low: "text-orange-300",
    critical: "text-red-300",
    error: "text-red-400",
  }

  const markRead = async (id: string) => {
    try { await apiFetch(`/v1/wallet-alerts/${id}/read`, { method: "PATCH" }); refetch() } catch { /* ignore */ }
  }
  const markAllRead = async () => {
    try { await apiFetch(`/v1/wallet-alerts/mark-all-read`, { method: "POST" }); refetch() } catch { /* ignore */ }
  }
  const clearRead = async () => {
    try { await apiFetch(`/v1/wallet-alerts/clear`, { method: "POST" }); refetch() } catch { /* ignore */ }
  }

  return (
    <div className="relative">
      <button
        ref={btnRef}
        onClick={() => setOpen((o) => {
          // Anchor the portaled dropdown to the bell's on-screen position.
          if (!o && btnRef.current) {
            const r = btnRef.current.getBoundingClientRect()
            setCoords({ top: Math.round(r.bottom + 8), right: Math.round(Math.max(8, window.innerWidth - r.right)) })
          }
          return !o
        })}
        className="relative p-2 rounded-lg text-sc-muted hover:text-white hover:bg-sc-hover"
        title={`${unread} unread alert${unread === 1 ? "" : "s"}`}
      >
        <NotificationIcon size={18} />
        {unread > 0 && (
          <span className="absolute top-1 right-1 min-w-[16px] h-[16px] px-1 rounded-full bg-red-500 text-white text-[10px] font-bold flex items-center justify-center">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>
      {/* Portaled to <body> so the header's liquid-glass backdrop-filter (which
          creates a stacking context) can't trap the panel behind page content. */}
      {open && createPortal(
        <>
          <div className="fixed inset-0 z-[90]" onClick={() => setOpen(false)} />
          <div
            className="fixed w-96 max-h-[70vh] overflow-y-auto bg-sc-bg-raised border border-sc-border rounded-xl shadow-lg z-[100]"
            style={{ top: coords.top, right: coords.right }}
          >
            <div className="flex items-center gap-2 px-3 py-2 border-b border-sc-border">
              <NotificationIcon size={14} className="text-sc-muted" />
              <span className="text-sm font-medium text-white">Notifications</span>
              <span className="text-xs text-sc-dim tabular-nums">{unread} unread</span>
              <div className="ml-auto flex gap-1">
                <button onClick={markAllRead} className="text-[10px] px-2 py-1 rounded bg-sc-hover hover:bg-sc-elevated text-sc-muted">Mark all read</button>
                <button onClick={clearRead} className="text-[10px] px-2 py-1 rounded bg-sc-hover hover:bg-sc-elevated text-sc-muted">Clear read</button>
              </div>
            </div>
            {alerts.length === 0 ? (
              <div className="p-6 text-center text-xs text-sc-dim">No alerts. Wallet Guard pages here when a wallet drops below a threshold or a reconciliation mismatch shows up.</div>
            ) : (
              alerts.map((a) => (
                <button
                  key={a.id}
                  onClick={() => markRead(a.id)}
                  className={`w-full text-left px-3 py-2.5 border-b border-sc-border/50 hover:bg-sc-row transition-colors ${a.is_read ? "opacity-60" : ""}`}
                >
                  <div className="flex items-start gap-2">
                    <div className={`mt-0.5 w-1.5 h-1.5 rounded-full shrink-0 ${a.is_read ? "bg-sc-border-strong" : "bg-red-400"}`} />
                    <div className="flex-1 min-w-0">
                      <div className={`text-xs font-medium ${tone[a.severity]} truncate`}>{a.title}</div>
                      <div className="text-[11px] text-sc-muted mt-0.5 leading-snug line-clamp-3">{a.message}</div>
                      <div className="text-[10px] text-sc-meta mt-1">
                        Wallet Guard · {new Date(a.created_at).toLocaleString()}
                      </div>
                    </div>
                  </div>
                </button>
              ))
            )}
          </div>
        </>,
        document.body,
      )}
    </div>
  )
}

// Top-level items always visible (no group header)
export const topItems = [
  { to: "/", icon: HomeIcon, label: "Home" },
  { to: "/reflect", icon: AiIcon, label: "Reflect" },
  { to: "/evolution", icon: EvolutionIcon, label: "Evolution" },
  { to: "/chat", icon: ChatIcon, label: "Chat" },
  { to: "/deep-research", icon: DeepResearchIcon, label: "Deep Research" },
  { to: "/deep-thought", icon: DeepThoughtIcon, label: "Deep Thought" },
  { to: "/code", icon: CodeIcon, label: "Code" },
  { to: "/heartbeat", icon: HeartbeatIcon, label: "Heartbeat" },
  { to: "/channels", icon: ChannelsIcon, label: "Channels" },
  { to: "/browser", icon: BrowserIcon, label: "Browser" },
  { to: "/library", icon: LibraryIcon, label: "Library" },
  ...(SANDY_ENABLED ? [{ to: "/voice", icon: VoiceIcon, label: "Voice" }] : []),
  { to: "/terminal", icon: TerminalIcon, label: "Terminal" },
  { to: "/docs", icon: DocsIcon, label: "Docs" },
]

// Grouped sections - collapsible
export const navGroups: Array<{ key: string; label: string; items: Array<{ to: string; icon: IconType; label: string }> }> = [
  {
    key: "work",
    label: "Work",
    items: [
      // Tasks moved into Observability (Insights) - same kind of activity view.
      { to: "/work", icon: TasksIcon, label: "Work" },
      { to: "/kanban", icon: KanbanIcon, label: "Kanban" },
      { to: "/projects", icon: ProjectsIcon, label: "Projects" },
      { to: "/curator", icon: CuratorIcon, label: "Curator" },
      { to: "/schedules", icon: SchedulesIcon, label: "Scheduled Tasks" },
      { to: "/workflows", icon: WorkflowIcon, label: "Workflows" },
      { to: "/loops", icon: LoopsIcon, label: "Loops" },
      { to: "/widgets", icon: WidgetsIcon, label: "Widgets" },
      { to: "/apps", icon: AppsIcon, label: "Apps" },
      { to: "/draw", icon: DrawIcon, label: "Draw" },
      { to: "/canvas", icon: CanvasIcon, label: "Canvas" },
      { to: "/sandbar-design", icon: DesignIcon, label: "SandBar Design" },
      { to: "/headhunter", icon: HeadhunterIcon, label: "Headhunter" },
    ],
  },
  {
    key: "ai",
    label: "AI",
    items: [
      { to: "/assistants", icon: AssistantsIcon, label: "Assistants" },
      { to: "/agents", icon: AgentIcon, label: "Agents" },
      { to: "/multi-agents", icon: MultiAgentIcon, label: "Multi-Agents" },
      { to: "/sand", icon: SandIcon, label: "SAND" },
      { to: "/skills", icon: SkillsIcon, label: "Skills" },
      { to: "/tools", icon: ToolsIcon, label: "Tools" },
      { to: "/memory", icon: MemoryIcon, label: "Memory" },
    ],
  },
  {
    key: "models",
    label: "Models & Integrations",
    items: [
      { to: "/models", icon: ModelIcon, label: "Models" },
      { to: "/model-apis", icon: ModelApiIcon, label: "Model APIs" },
      { to: "/mcp", icon: McpIcon, label: "MCP" },
      { to: "/integrations", icon: IntegrationsIcon, label: "Integrations" },
      { to: "/routing", icon: RoutingIcon, label: "Routing" },
    ],
  },
  {
    key: "insights",
    label: "Insights",
    items: [
      { to: "/cost", icon: CostIcon, label: "Cost" },
      { to: "/wallets", icon: WalletIcon, label: "Wallet Guard" },
      { to: "/observability", icon: ObservabilityIcon, label: "Observability" },
      // Events (System Events) moved into Observability - same log data.
      // Dead Letters moved to the Utilities group below.
      { to: "/reports", icon: MetaHarnessIcon, label: "Meta-Harness" },
      { to: "/alerts", icon: AlertsIcon, label: "Alerts" },
      { to: "/kairos-config", icon: TuneIcon, label: "KAIROS Config" },
    ],
  },
  {
    key: "labs",
    label: "Labs",
    items: [
      { to: "/autoskill", icon: AutoSkillIcon, label: "AutoSkill" },
      { to: "/synthesizer", icon: AiIcon, label: "Synthesizer" },
      { to: "/experiments", icon: ExperimentIcon, label: "Experiments" },
    ],
  },
  {
    key: "utilities",
    label: "Utilities",
    items: [
      { to: "/dead-letter", icon: DeadLetterIcon, label: "Dead Letters" },
    ],
  },
]

// Bottom items, always visible
export const bottomItems = [
  { to: "/trust", icon: SecurityIcon, label: "Trust" },
  // Account was merged into Settings (Account & Security section there).
  { to: "/settings", icon: SettingsIcon, label: "Settings" },
]

export default function Layout() {
  const [expanded, setExpanded] = useState(true)
  const [profileOpen, setProfileOpen] = useState(false)
  const navigate = useNavigate()
  const isMobile = useViewportIsMobile()
  // Mobile-only: the sidebar renders as a full-page overlay menu. Opening it
  // shows every category full-screen; selecting one navigates and the menu
  // auto-closes (on route change). Desktop is unaffected (md: classes).
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const location = useLocation()
  useEffect(() => { setMobileNavOpen(false) }, [location.pathname])
  // Mobile swipe: a decisive right-swipe from the left third opens the
  // category menu; a left-swipe closes it. Phone-width only, horizontal-only.
  // NOTE: iOS Safari reserves the extreme left edge (< ~18px) for its own
  // back gesture, so we start our zone PAST that edge.
  useEffect(() => {
    let startX = 0, startY = 0, tracking = false
    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1 || window.innerWidth >= 768) return
      startX = e.touches[0].clientX; startY = e.touches[0].clientY; tracking = true
    }
    const onEnd = (e: TouchEvent) => {
      if (!tracking) return
      tracking = false
      const t = e.changedTouches[0]
      const dx = t.clientX - startX, dy = t.clientY - startY
      if (Math.abs(dx) < 55 || Math.abs(dx) < Math.abs(dy) * 1.4) return
      if (dx > 0 && startX > 18 && startX < window.innerWidth * 0.4 && !mobileNavOpen) setMobileNavOpen(true)
      else if (dx < 0 && mobileNavOpen) setMobileNavOpen(false)
    }
    window.addEventListener("touchstart", onStart, { passive: true })
    window.addEventListener("touchend", onEnd, { passive: true })
    return () => { window.removeEventListener("touchstart", onStart); window.removeEventListener("touchend", onEnd) }
  }, [mobileNavOpen])
  // Group open/closed state is shared with the mobile category menu, see
  // layout/useNavGroupsState (Utilities starts collapsed on both surfaces).
  const { openGroups, toggleGroup } = useNavGroupsState(navGroups)
  const { data: profile } = useQuery({
    queryKey: ["profile"],
    queryFn: () => apiFetch<Profile>("/v1/profile"),
  })

  return (
    <div className="sc-shell-root flex h-screen bg-sc-bg">
      {/* Sidebar. Desktop: always visible, toggles full (w-56) / icon-only
          (w-14). Mobile: a full-page overlay menu - hidden until the header
          hamburger opens it, then it covers the screen (all categories) and
          closes on navigation. */}
      <aside className={`sc-chrome sc-mobile-nav bg-sc-bg-raised border-r border-sc-border flex-col shrink-0 transition-all duration-200 md:flex md:static ${expanded ? "md:w-56" : "md:w-14"} max-md:fixed max-md:inset-0 max-md:z-50 max-md:w-full max-md:overflow-y-auto ${mobileNavOpen ? "max-md:flex" : "max-md:hidden"}`}>
        {/* Header - pt-safe keeps the wordmark below the iOS status bar /
            Dynamic Island when the desktop layout is viewed on a phone
            (env(safe-area-inset-top) is 0 on desktop, so no change there). */}
        <div className={`flex items-center min-h-14 pt-safe border-b border-sc-border ${expanded ? "px-4 gap-2" : "justify-center"}`}>
          {expanded && <span className="text-lg font-bold text-white truncate">SandCastles</span>}
          {!expanded && (
            <button onClick={() => setExpanded(true)} className="text-sc-muted hover:text-white transition-colors" title="Expand sidebar">
              <ExpandIcon size={18} />
            </button>
          )}
          {/* Mobile-only: close the full-page menu without navigating. */}
          <button onClick={() => setMobileNavOpen(false)} className="md:hidden ml-auto w-9 h-9 flex items-center justify-center rounded-lg text-sc-muted hover:text-white hover:bg-sc-hover" aria-label="Close menu">
            <CloseIcon size={20} />
          </button>
        </div>

        {/* Nav items */}
        <nav className="flex-1 py-2 overflow-y-auto">
          {/* Top-level items */}
          {topItems.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === "/"}
              title={expanded ? undefined : item.label}
              className={({ isActive }) =>
                `flex items-center ${expanded ? "gap-3 px-4 py-2 mx-2" : "justify-center px-0 py-2 mx-1"} rounded-lg text-sm transition-colors ${
                  isActive ? "bg-sc-accent/10 text-sc-accent" : "text-sc-muted hover:text-white hover:bg-sc-accent/10"
                }`
              }
            >
              <item.icon size={20} />
              {expanded && item.label}
            </NavLink>
          ))}

          {/* Grouped sections */}
          {navGroups.map((group) => {
            const open = openGroups[group.key] !== false
            return (
              <div key={group.key} className="mt-2">
                {expanded ? (
                  <button
                    onClick={() => toggleGroup(group.key)}
                    className="w-full flex items-center justify-between px-4 py-1 text-[10px] font-semibold uppercase tracking-wider text-sc-meta hover:text-sc-muted transition-colors"
                  >
                    <span>{group.label}</span>
                    {open ? <ChevronDownIcon size={10} /> : <ChevronRightIcon size={10} />}
                  </button>
                ) : (
                  <div className="mx-2 my-1 border-t border-sc-border" />
                )}
                {(open || !expanded) && group.items.map((item) => (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    title={expanded ? undefined : item.label}
                    className={({ isActive }) =>
                      `flex items-center ${expanded ? "gap-3 px-4 py-2 mx-2" : "justify-center px-0 py-2 mx-1"} rounded-lg text-sm transition-colors ${
                        isActive ? "bg-sc-accent/10 text-sc-accent" : "text-sc-muted hover:text-white hover:bg-sc-accent/10"
                      }`
                    }
                  >
                    <item.icon size={20} />
                    {expanded && item.label}
                  </NavLink>
                ))}
              </div>
            )
          })}

          {/* Bottom items */}
          <div className="mt-2">
            {expanded && <div className="mx-2 my-1 border-t border-sc-border" />}
            {bottomItems.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                title={expanded ? undefined : item.label}
                className={({ isActive }) =>
                  `flex items-center ${expanded ? "gap-3 px-4 py-2 mx-2" : "justify-center px-0 py-2 mx-1"} rounded-lg text-sm transition-colors ${
                    isActive ? "bg-sc-accent/10 text-sc-accent" : "text-sc-muted hover:text-white hover:bg-sc-accent/10"
                  }`
                }
              >
                <item.icon size={20} />
                {expanded && item.label}
              </NavLink>
            ))}
          </div>
        </nav>

        {/* Profile */}
        <div className="p-2 border-t border-sc-border">
          <button
            onClick={() => { if (isMobile) setProfileOpen(true); else navigate("/settings") }}
            title={expanded ? undefined : (profile?.username ?? "Profile")}
            className={`flex items-center ${expanded ? "gap-3 px-3" : "justify-center px-0"} py-2 mx-0 w-full rounded-lg text-sm text-sc-muted hover:text-white hover:bg-sc-accent/10 transition-colors`}
          >
            {profile?.avatar_url ? (
              <img src={profile.avatar_url} alt={profile.username} className="w-8 h-8 rounded-full object-cover border border-sc-border shrink-0" />
            ) : (
              <div className="w-8 h-8 rounded-full bg-gradient-to-br from-sc-accent to-purple-600 flex items-center justify-center text-white font-bold text-sm shrink-0 border border-sc-border">
                {(profile?.username ?? "U").charAt(0).toUpperCase()}
              </div>
            )}
            {expanded && (
              <div className="flex-1 min-w-0 text-left">
                <div className="text-sm text-white font-medium truncate">{profile?.username ?? "User"}</div>
                <div className="text-[10px] text-sc-dim">View profile</div>
              </div>
            )}
          </button>
        </div>
      </aside>

      {/* Main content */}
      <div className="flex-1 flex flex-col min-w-0">
        <header className="sc-chrome flex items-center min-h-14 pt-safe px-4 border-b border-sc-border bg-sc-bg-raised">
          {/* Mobile-only: hamburger + persistent SandCastles wordmark, so the
              brand stays at the top of every page (desktop keeps it in the
              sidebar instead). */}
          <button onClick={() => setMobileNavOpen(true)} className="md:hidden w-9 h-9 -ml-1 flex items-center justify-center rounded-lg text-sc-muted hover:text-white hover:bg-sc-hover" aria-label="Open menu">
            <MenuIcon size={20} />
          </button>
          <span className="md:hidden text-base font-bold text-white ml-1">SandCastles</span>
          {expanded && (
            <button onClick={() => setExpanded(false)} className="hidden md:inline-flex text-sc-muted hover:text-white transition-colors" title="Collapse sidebar">
              <CollapseIcon size={18} />
            </button>
          )}
          <div className="ml-auto flex items-center gap-1">
            {/* Global search / command palette - makes Cmd-K discoverable. */}
            <button
              onClick={() => window.dispatchEvent(new Event("open-command-palette"))}
              title="Search pages & apps (Cmd/Ctrl-K)"
              className="hidden sm:inline-flex items-center gap-2 pl-2.5 pr-2 py-1.5 mr-1 rounded-lg border border-sc-border text-sc-muted hover:text-sc-text hover:bg-sc-hover transition-colors text-xs"
            >
              <Search size={14} /> Search
              <kbd className="text-[10px] border border-sc-border rounded px-1 py-0.5 text-sc-dim">⌘K</kbd>
            </button>
            <ShortcutsMenu />
            <FeedbackButton />
            <NotificationBell />
          </div>
        </header>

        <main className="sc-glass-panel flex-1 overflow-y-auto p-6">
          <Outlet />
        </main>
      </div>

      {profileOpen && <ProfileDialog onClose={() => setProfileOpen(false)} />}
    </div>
  )
}
