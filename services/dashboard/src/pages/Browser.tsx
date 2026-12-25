/**
 * Browser - a real web browser built into SandCastles. The centerpiece is
 * the live view: the session's Chromium screen streamed in real time, fully
 * interactive (URL bar, clicks, typing, scrolling). The agent panel drives
 * the SAME tab, so you can hand tasks to the agent and watch it browse, or
 * take over yourself at any moment. Desktop: sessions rail, live browser,
 * collapsible agent chat. Mobile: sessions list, then Browser/Agent tabs.
 */
import { useState, useEffect, useRef } from "react"
import { createPortal } from "react-dom"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { apiFetch } from "../lib/api"
import { useIsMobile } from "../hooks/useIsMobile"
import LiveView from "../components/browser/LiveView"
import {
  ArrowDown, Bot, ChevronDown, ChevronLeft, ChevronRight, FileText, Globe, Keyboard,
  Loader2, Maximize2, Play, Plus, Send, Square, Target, Trash2, X,
} from "../components/lucide"

const isStoppedStatus = (status: string) => status === "stopped" || status === "error"

/**
 * Session status light. Three states:
 *   green  (pulsing) - running: the agent is actively using the browser (this
 *                      is the only state that consumes usage)
 *   yellow           - idle/ready: session is warm but nothing is running
 *   red              - stopped/error: the browser is torn down, nothing running
 * When `onToggle` is given the light is a button: click a green/yellow light to
 * stop the session (goes red), click a red one to resume it (goes yellow).
 * Sits in the top-right corner of each session box.
 */
function StatusLight({ status, onToggle }: { status: string; onToggle?: () => void }) {
  const running = status === "running"
  const stopped = isStoppedStatus(status)
  const color = running ? "#22c55e" : stopped ? "#ef4444" : "#eab308"
  const stateTitle = running ? "Running - the agent is using this browser (consuming usage)"
    : stopped ? (status === "error" ? "Error - stopped" : "Stopped")
    : "Ready - idle, not consuming usage"
  const dot = (
    <span className="relative flex h-2.5 w-2.5">
      {running && (
        <span className="absolute inline-flex h-full w-full rounded-full opacity-75 animate-ping" style={{ backgroundColor: color }} />
      )}
      <span className="relative inline-flex h-2.5 w-2.5 rounded-full"
        style={{ backgroundColor: color, boxShadow: running ? `0 0 8px 1px ${color}` : `0 0 3px 0 ${color}` }} />
    </span>
  )
  if (!onToggle) return <span className="flex" title={stateTitle}>{dot}</span>
  return (
    <button
      onClick={(event) => { event.stopPropagation(); onToggle() }}
      title={stopped ? "Click to resume this session" : "Click to stop this session"}
      className="flex items-center justify-center p-1.5 -m-1.5 rounded-full hover:scale-125 transition-transform">
      {dot}
    </button>
  )
}

interface SessionListItem { id: string; title: string; status: string; message_count: number; updated_at: string }
interface Entry { role: "user" | "assistant" | "step"; content: string; tool?: string; detail?: string; shot?: string; at: string }
interface Session { id: string; title: string; status: string; messages: Entry[]; error: string | null }

const TOOL_ICON: Record<string, React.ReactNode> = {
  browser_navigate: <Globe size={12} />,
  browser_read: <FileText size={12} />,
  browser_click: <Target size={12} />,
  browser_type: <Keyboard size={12} />,
  browser_scroll: <ArrowDown size={12} />,
}

function StepChip({ entry, sessionId }: { entry: Entry; sessionId: string }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="ml-1">
      <div className="flex items-start gap-2">
        <button onClick={() => setOpen((value) => !value)}
          className="inline-flex items-center gap-1.5 text-[11px] px-2 py-1 rounded-md border border-sc-border bg-sc-bg-raised text-sc-muted hover:text-sc-text hover:border-sc-border-strong transition-colors max-w-full min-h-[28px]">
          <span className="text-sc-accent shrink-0">{TOOL_ICON[entry.tool ?? ""] ?? <Globe size={12} />}</span>
          <span className="truncate">{entry.content}</span>
          <ChevronDown size={11} className={`shrink-0 transition-transform ${open ? "rotate-180" : ""}`} />
        </button>
        {entry.shot && (
          <a href={`/v1/browser/sessions/${sessionId}/shot/${entry.shot}`} target="_blank" rel="noreferrer" className="shrink-0" title="Open screenshot">
            <img src={`/v1/browser/sessions/${sessionId}/shot/${entry.shot}`} alt="screenshot"
              className="h-12 rounded border border-sc-border hover:border-sc-accent transition-colors" loading="lazy" />
          </a>
        )}
      </div>
      {open && (
        <div className="mt-1 space-y-1.5">
          {entry.shot && (
            <img src={`/v1/browser/sessions/${sessionId}/shot/${entry.shot}`} alt="screenshot"
              className="max-w-full rounded-lg border border-sc-border" loading="lazy" />
          )}
          {entry.detail && (
            <pre className="p-2.5 rounded-md bg-sc-bg border border-sc-border text-[11px] text-sc-muted font-mono whitespace-pre-wrap max-h-64 overflow-y-auto">{entry.detail}</pre>
          )}
        </div>
      )}
    </div>
  )
}

function AgentPanel({ session, running }: { session: Session; running: boolean }) {
  const qc = useQueryClient()
  const [input, setInput] = useState("")
  const bottomRef = useRef<HTMLDivElement>(null)

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }) }, [session.messages?.length, running])

  const send = useMutation({
    mutationFn: (content: string) => apiFetch(`/v1/browser/sessions/${session.id}/message`, { method: "POST", body: JSON.stringify({ content }) }),
    onSuccess: () => { setInput(""); qc.invalidateQueries({ queryKey: ["browser-session", session.id] }); qc.invalidateQueries({ queryKey: ["browser-sessions"] }) },
  })
  const canSend = input.trim().length > 0 && !running && !send.isPending

  return (
    <div className="flex flex-col h-full min-h-0 rounded-xl border border-sc-border bg-sc-surface overflow-hidden">
      <div className="px-3 py-2 border-b border-sc-border flex items-center gap-1.5 shrink-0">
        <Bot size={13} className="text-sc-accent" />
        <span className="text-xs font-semibold text-white">Agent</span>
        <span className="text-[10px] text-sc-dim ml-auto">drives this same browser</span>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3">
        {(session.messages ?? []).length === 0 && (
          <p className="text-xs text-sc-dim leading-relaxed">
            Hand the browser to the agent: "find the top 3 results for X and summarize them",
            "check whether this product is in stock". You will see it browsing live on the left.
          </p>
        )}
        {(session.messages ?? []).map((message, messageIndex) => {
          if (message.role === "user") {
            return <div key={messageIndex} className="ml-auto max-w-[90%] w-fit rounded-xl rounded-br-sm bg-sc-accent/15 border border-sc-accent/25 px-3 py-1.5 text-xs text-sc-text-bright whitespace-pre-wrap">{message.content}</div>
          }
          if (message.role === "step") return <StepChip key={messageIndex} entry={message} sessionId={session.id} />
          return (
            <div key={messageIndex} className="max-w-[95%] rounded-xl rounded-bl-sm bg-sc-bg-raised border border-sc-border px-3 py-2">
              <div className="text-xs text-sc-text [&_p]:my-1 [&_ul]:pl-4 [&_ul]:list-disc [&_ol]:pl-4 [&_ol]:list-decimal [&_a]:text-sc-accent [&_a]:underline">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown>
              </div>
            </div>
          )
        })}
        {running && (
          <div className="flex items-center gap-2 text-[11px] text-sc-muted"><Loader2 size={12} className="animate-spin text-sc-accent" /> Browsing, watch it live…</div>
        )}
        {session.status === "error" && session.error && (
          <div className="rounded-md border border-sc-error/40 bg-sc-error/10 px-2.5 py-1.5 text-[11px] text-sc-error">{session.error}</div>
        )}
        <div ref={bottomRef} />
      </div>
      <div className="border-t border-sc-border p-2 shrink-0">
        <div className="flex items-end gap-1.5">
          <textarea value={input} onChange={(event) => setInput(event.target.value)} rows={2}
            onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && canSend) { event.preventDefault(); send.mutate(input.trim()) } }}
            placeholder={running ? "The agent is browsing…" : "What should it do on the web?"}
            disabled={running}
            className="flex-1 bg-sc-elevated border border-sc-border-strong rounded-lg px-2.5 py-1.5 text-[16px] md:text-xs text-sc-text-bright focus:outline-none focus:ring-1 focus:ring-sc-accent resize-none disabled:opacity-60" />
          <button onClick={() => send.mutate(input.trim())} disabled={!canSend}
            className="flex items-center px-3 py-2 rounded-lg text-xs font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50 shrink-0 min-h-[36px]">
            {send.isPending || running ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
          </button>
        </div>
        {send.isError && <p className="text-[11px] text-sc-error mt-1">{(send.error as Error).message}</p>}
      </div>
    </div>
  )
}

export default function Browser() {
  const qc = useQueryClient()
  const isMobile = useIsMobile()
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [showAgent, setShowAgent] = useState(true)
  const [railCollapsed, setRailCollapsed] = useState(false)
  const [mobileTab, setMobileTab] = useState<"browser" | "agent">("browser")
  const [fullscreen, setFullscreen] = useState(false)

  const { data: listData } = useQuery({
    queryKey: ["browser-sessions"],
    queryFn: () => apiFetch<{ sessions: SessionListItem[] }>("/v1/browser/sessions"),
    refetchInterval: 6000,
  })
  const sessions = listData?.sessions ?? []

  const { data: detail } = useQuery({
    queryKey: ["browser-session", selectedId],
    queryFn: () => apiFetch<{ session: Session }>(`/v1/browser/sessions/${selectedId}`),
    enabled: !!selectedId,
    refetchInterval: (q) => ((q.state.data as { session?: Session } | undefined)?.session?.status === "running" ? 1500 : 5000),
  })
  const session = detail?.session
  const running = session?.status === "running"

  useEffect(() => { setMobileTab("browser") }, [selectedId])

  const create = useMutation({
    mutationFn: () => apiFetch<{ id: string }>("/v1/browser/sessions", { method: "POST", body: JSON.stringify({}) }),
    onSuccess: (result) => { setSelectedId(result.id); qc.invalidateQueries({ queryKey: ["browser-sessions"] }) },
  })
  const del = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/browser/sessions/${id}`, { method: "DELETE" }),
    onSuccess: (_result, id) => { if (selectedId === id) setSelectedId(null); qc.invalidateQueries({ queryKey: ["browser-sessions"] }) },
  })
  const refreshSession = (id: string) => {
    qc.invalidateQueries({ queryKey: ["browser-sessions"] })
    qc.invalidateQueries({ queryKey: ["browser-session", id] })
  }
  const stopSession = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/browser/sessions/${id}/stop`, { method: "POST" }),
    onSuccess: (_result, id) => refreshSession(id),
  })
  const resumeSession = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/browser/sessions/${id}/resume`, { method: "POST" }),
    onSuccess: (_result, id) => refreshSession(id),
  })
  // Clicking a status light: stop a live session (green/yellow), or resume a
  // stopped one (red). Mirrors the header Stop/Resume button.
  const toggleSession = (id: string, status: string) => {
    if (isStoppedStatus(status)) resumeSession.mutate(id)
    else stopSession.mutate(id)
  }

  // Keep the fullscreen overlay honest: close it if the session goes away, and
  // let Escape dismiss it (the X is the primary control).
  useEffect(() => { if (!selectedId) setFullscreen(false) }, [selectedId])
  useEffect(() => {
    if (!fullscreen) return
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setFullscreen(false) }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [fullscreen])

  // Collapsed rail (desktop): a slim strip so the browser gets full width to
  // watch the agent. Shows the New button, a status dot per session, and an
  // expand arrow.
  const collapsedRail = (
    <div className="flex flex-col items-center gap-2 w-12 shrink-0 min-h-0 rounded-xl border border-sc-border bg-sc-surface py-2 px-1">
      <button onClick={() => setRailCollapsed(false)} title="Show sessions"
        className="p-1.5 rounded-md text-sc-muted hover:text-white hover:bg-sc-hover min-h-[32px]">
        <ChevronRight size={16} />
      </button>
      <div className="h-px w-6 bg-sc-border shrink-0" />
      <button onClick={() => create.mutate()} disabled={create.isPending} title="New session"
        className="p-1.5 rounded-md text-sc-accent hover:bg-sc-hover min-h-[32px]">
        {create.isPending ? <Loader2 size={13} className="animate-spin" /> : <Plus size={15} />}
      </button>
      <div className="flex-1 overflow-y-auto flex flex-col items-center gap-3 pt-1 min-h-0">
        {sessions.map((sessionItem) => (
          <button key={sessionItem.id} onClick={() => setSelectedId(sessionItem.id)} title={sessionItem.title}
            className={`p-1.5 rounded-md hover:bg-sc-hover ${selectedId === sessionItem.id ? "bg-sc-bg-raised ring-1 ring-sc-accent" : ""}`}>
            <StatusLight status={sessionItem.status} />
          </button>
        ))}
      </div>
    </div>
  )

  const sessionsRail = (
    <div className={`flex flex-col min-h-0 ${isMobile ? "flex-1" : "w-60 shrink-0"}`}>
      <style>{`@keyframes sc-session-breathe {
        0%,100% { box-shadow: 0 0 0 1px rgba(96,165,250,0.30); }
        50%     { box-shadow: 0 0 0 1.5px rgba(96,165,250,0.85), 0 0 12px 1px rgba(96,165,250,0.40); }
      }`}</style>
      <div className="flex items-center justify-between mb-2 shrink-0">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-sc-dim">Sessions</h2>
        <div className="flex items-center gap-1">
          <button onClick={() => create.mutate()} disabled={create.isPending}
            className="flex items-center gap-1 text-xs text-sc-accent hover:underline min-h-[32px] px-1">
            {create.isPending ? <Loader2 size={12} className="animate-spin" /> : <Plus size={13} />} New
          </button>
          {!isMobile && (
            <button onClick={() => setRailCollapsed(true)} title="Collapse sessions (wider browser)"
              className="p-1 rounded text-sc-dim hover:text-white min-h-[30px]">
              <ChevronLeft size={15} />
            </button>
          )}
        </div>
      </div>
      <div className="flex-1 overflow-y-auto space-y-2 min-h-0">
        {sessions.length === 0 && <p className="text-xs text-sc-dim">No sessions yet. Each one is its own private browser that stays warm between visits.</p>}
        {sessions.map((sessionItem) => {
          const running = sessionItem.status === "running"
          return (
            <div key={sessionItem.id}
              className={`group relative rounded-lg border p-3 cursor-pointer transition ${selectedId === sessionItem.id ? "border-sc-accent bg-sc-surface" : running ? "border-blue-400/40 bg-sc-bg-raised" : "border-sc-border bg-sc-bg-raised hover:border-sc-border-strong"}`}
              style={running ? { animation: "sc-session-breathe 2.6s ease-in-out infinite" } : undefined}
              onClick={() => setSelectedId(sessionItem.id)}>
              {/* status light, top-right corner - click to stop/resume */}
              <div className="absolute top-2 right-2">
                <StatusLight status={sessionItem.status} onToggle={() => toggleSession(sessionItem.id, sessionItem.status)} />
              </div>
              <div className="pr-4">
                <div className="text-sm font-medium text-white line-clamp-2">{sessionItem.title}</div>
                <div className="flex items-center justify-between mt-1">
                  <div className="flex items-center gap-1.5 text-[10px] text-sc-dim">
                    {running && <Loader2 size={10} className="animate-spin text-blue-400" />}
                    {sessionItem.message_count} entries
                  </div>
                  <button onClick={(event) => { event.stopPropagation(); del.mutate(sessionItem.id) }} title="Delete session (stops its browser)"
                    className={`${isMobile ? "" : "opacity-0 group-hover:opacity-100"} p-1 rounded text-sc-dim hover:text-sc-error min-h-[28px]`}><Trash2 size={13} /></button>
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )

  return (
    <div className="flex flex-col h-[calc(100dvh-7rem)] min-h-[24rem]">
      {(!isMobile || !selectedId) && (
        <div className="flex items-center gap-2 mb-3 shrink-0">
          <h1 className="text-2xl font-bold text-white flex items-center gap-2"><Globe size={22} className="text-sc-accent" /> Browser</h1>
          {!isMobile && session && (
            <div className="ml-auto flex items-center gap-1.5">
              {isStoppedStatus(session.status) ? (
                <button onClick={() => resumeSession.mutate(session.id)} disabled={resumeSession.isPending}
                  title="Resume this session"
                  className="flex items-center gap-1.5 text-[11px] px-2.5 py-1.5 rounded-md border border-green-500/50 text-green-400 hover:bg-green-500/10 disabled:opacity-50 min-h-[30px]">
                  {resumeSession.isPending ? <Loader2 size={12} className="animate-spin" /> : <Play size={12} />} Resume
                </button>
              ) : (
                <button onClick={() => stopSession.mutate(session.id)} disabled={stopSession.isPending}
                  title="Stop this session (tears down its browser, frees usage)"
                  className="flex items-center gap-1.5 text-[11px] px-2.5 py-1.5 rounded-md border border-red-500/50 text-red-400 hover:bg-red-500/10 disabled:opacity-50 min-h-[30px]">
                  {stopSession.isPending ? <Loader2 size={12} className="animate-spin" /> : <Square size={11} />} Stop
                </button>
              )}
              <button onClick={() => setFullscreen(true)} title="Fullscreen: browser + agent only"
                className="flex items-center gap-1.5 text-[11px] px-2.5 py-1.5 rounded-md border border-sc-border text-sc-muted hover:text-white hover:border-sc-border-strong min-h-[30px]">
                <Maximize2 size={12} /> Fullscreen
              </button>
              <button onClick={() => setShowAgent((value) => !value)}
                className={`flex items-center gap-1.5 text-[11px] px-2.5 py-1.5 rounded-md border min-h-[30px] ${showAgent ? "border-sc-accent text-sc-accent" : "border-sc-border text-sc-muted hover:text-white"}`}>
                <Bot size={12} /> Agent
              </button>
            </div>
          )}
        </div>
      )}

      {isMobile && selectedId && (
        <div className="flex items-center gap-1.5 mb-2 shrink-0">
          <button onClick={() => setSelectedId(null)} className="p-1.5 rounded text-sc-muted hover:text-white shrink-0" title="Back to sessions">
            <ChevronLeft size={17} />
          </button>
          <div className="flex flex-1 rounded-lg border border-sc-border overflow-hidden">
            <button onClick={() => setMobileTab("browser")}
              className={`flex-1 flex items-center justify-center gap-1.5 py-2 text-xs font-medium ${mobileTab === "browser" ? "bg-sc-accent/15 text-sc-accent" : "text-sc-muted"}`}>
              <Globe size={12} /> Browser
            </button>
            <button onClick={() => setMobileTab("agent")}
              className={`flex-1 flex items-center justify-center gap-1.5 py-2 text-xs font-medium border-l border-sc-border ${mobileTab === "agent" ? "bg-sc-accent/15 text-sc-accent" : "text-sc-muted"}`}>
              <Bot size={12} /> Agent {running && <Loader2 size={10} className="animate-spin" />}
            </button>
          </div>
        </div>
      )}

      <div className="flex flex-1 min-h-0 gap-4">
        {isMobile
          ? (!selectedId && sessionsRail)
          : (railCollapsed ? collapsedRail : sessionsRail)}
        {!isMobile && !session && (
          <div className="flex-1 text-sm text-sc-dim rounded-xl border border-dashed border-sc-border p-8 flex items-center justify-center text-center">
            Create a session to open the built-in browser. Browse it yourself, or hand tasks to the agent and watch it work the same page.
          </div>
        )}
        {session && (!isMobile || mobileTab === "browser") && (
          <div className="flex-1 min-w-0 min-h-0">
            <LiveView sessionId={session.id} agentRunning={!!running} />
          </div>
        )}
        {session && !isMobile && showAgent && (
          <div className="w-[360px] xl:w-[400px] shrink-0 min-h-0">
            <AgentPanel session={session} running={!!running} />
          </div>
        )}
        {session && isMobile && mobileTab === "agent" && (
          <div className="flex-1 min-w-0 min-h-0">
            <AgentPanel session={session} running={!!running} />
          </div>
        )}
      </div>

      {/* Fullscreen: the whole browser screen becomes just the live browser plus
          the agent chat. X in the top-upper-right (or Escape) closes it. Portalled
          to <body> so it escapes the app chrome and any backdrop-filter clipping. */}
      {fullscreen && session && createPortal(
        <div className="fixed inset-0 z-[120] bg-sc-bg flex flex-col">
          <div className="flex items-center gap-2 px-3 h-11 shrink-0 border-b border-sc-border">
            <Globe size={15} className="text-sc-accent shrink-0" />
            <span className="text-sm font-medium text-white truncate">{session.title}</span>
            <StatusLight status={session.status} />
            <button onClick={() => setFullscreen(false)} title="Exit fullscreen (Esc)"
              className="ml-auto flex items-center justify-center h-8 w-8 rounded-lg text-sc-muted hover:text-white hover:bg-sc-hover">
              <X size={18} />
            </button>
          </div>
          <div className="flex flex-col md:flex-row flex-1 min-h-0 gap-3 p-3">
            <div className="flex-1 min-w-0 min-h-0">
              <LiveView sessionId={session.id} agentRunning={!!running} />
            </div>
            <div className="shrink-0 min-h-0 h-2/5 md:h-auto md:w-[380px] xl:w-[440px]">
              <AgentPanel session={session} running={!!running} />
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
