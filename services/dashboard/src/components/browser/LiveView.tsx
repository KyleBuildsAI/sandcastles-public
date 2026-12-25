/**
 * LiveView - the built-in web browser. Connects to /v1/browser/live, renders
 * the session Chromium's screencast frames, and forwards clicks, scrolling,
 * typing, and navigation. The same tab the browser agent drives, so the user
 * can watch the agent work in real time or take the wheel themselves.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import { useIsMobile } from "../../hooks/useIsMobile"
import {
  ArrowLeft, ArrowRight, CornerDownLeft, Globe, Loader2, RefreshCw, RotateCw,
  Sparkles, Eye, EyeOff,
} from "../lucide"

type LiveState = "connecting" | "live" | "error" | "closed"

interface ServerMessage {
  type: string
  data?: string; w?: number; h?: number
  url?: string; title?: string
  message?: string
  // cursor overlay (agent activity)
  action?: string; x?: number; y?: number; label?: string; text?: string; direction?: string
}

// Synthetic agent cursor: position in DISPLAYED pixels (relative to the screen
// container), plus the kind of action and a caption. Driven by {type:"cursor"}.
interface AgentCursor { x: number; y: number; action: string; label: string; ripple: number }

// Keys forwarded as key events rather than text insertion.
const SPECIAL_KEYS = new Set([
  "Enter", "Backspace", "Delete", "Tab", "Escape",
  "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight",
  "Home", "End", "PageUp", "PageDown",
])
const KEY_CODES: Record<string, number> = {
  Enter: 13, Backspace: 8, Delete: 46, Tab: 9, Escape: 27,
  ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
  Home: 36, End: 35, PageUp: 33, PageDown: 34,
}

export default function LiveView({ sessionId, agentRunning }: { sessionId: string; agentRunning: boolean }) {
  const isMobile = useIsMobile()
  const wsRef = useRef<WebSocket | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const screenRef = useRef<HTMLImageElement>(null)
  const addressRef = useRef<HTMLInputElement>(null)
  const remoteSize = useRef({ w: 1280, h: 900 })
  const lastMove = useRef(0)
  const pendingNav = useRef<string | null>(null)
  const rippleSeq = useRef(0)
  const [agentCursor, setAgentCursor] = useState<AgentCursor | null>(null)
  const [showAgentCursor, setShowAgentCursor] = useState(true)
  const [state, setState] = useState<LiveState>("connecting")
  const [errorMessage, setErrorMessage] = useState("")
  const [frame, setFrame] = useState<string | null>(null)
  const [pageUrl, setPageUrl] = useState("")
  const [pageTitle, setPageTitle] = useState("")
  const [addressDraft, setAddressDraft] = useState("")
  const [addressFocused, setAddressFocused] = useState(false)
  const [typeDraft, setTypeDraft] = useState("")
  const [generation, setGeneration] = useState(0)

  const sendJson = useCallback((payload: Record<string, unknown>) => {
    const socket = wsRef.current
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload))
  }, [])

  const cursorHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // Place the synthetic agent cursor. Screen actions (move/click/type) carry
  // remote CSS px which we map onto the live <img>; navigate points at our own
  // address bar. Positions are in pixels relative to the LiveView root.
  const handleCursor = useCallback((msg: ServerMessage) => {
    const root = rootRef.current
    if (!root) return
    const rootRect = root.getBoundingClientRect()
    const action = msg.action ?? "move"
    let pos: { x: number; y: number } | null = null
    if (action === "navigate") {
      const addr = addressRef.current
      if (addr) {
        const r = addr.getBoundingClientRect()
        pos = { x: r.left - rootRect.left + Math.min(70, r.width * 0.4), y: r.top - rootRect.top + r.height / 2 }
      }
    } else if (msg.x != null && msg.y != null) {
      const img = screenRef.current
      if (img && remoteSize.current.w > 0 && remoteSize.current.h > 0) {
        const ir = img.getBoundingClientRect()
        pos = {
          x: (ir.left - rootRect.left) + (msg.x / remoteSize.current.w) * ir.width,
          y: (ir.top - rootRect.top) + (msg.y / remoteSize.current.h) * ir.height,
        }
      }
    }
    if (pos) {
      const ripple = action === "click" ? ++rippleSeq.current : rippleSeq.current
      setAgentCursor({ x: pos.x, y: pos.y, action, label: msg.label ?? "", ripple })
    } else if (msg.label) {
      setAgentCursor((prev) => (prev ? { ...prev, action, label: msg.label ?? "" } : prev))
    }
    // Auto-hide after a quiet spell so a finished run does not leave a ghost.
    if (cursorHideTimer.current) clearTimeout(cursorHideTimer.current)
    cursorHideTimer.current = setTimeout(() => setAgentCursor(null), 6000)
  }, [])

  useEffect(() => {
    setState("connecting")
    setErrorMessage("")
    setFrame(null)
    const protocol = window.location.protocol === "https:" ? "wss" : "ws"
    const socket = new WebSocket(`${protocol}://${window.location.host}/v1/browser/live`)
    wsRef.current = socket
    socket.onopen = () => {
      socket.send(JSON.stringify({
        type: "auth",
        token: localStorage.getItem("sandcastles_token") ?? "",
        session: sessionId,
      }))
    }
    socket.onmessage = (event) => {
      let msg: ServerMessage
      try { msg = JSON.parse(String(event.data)) as ServerMessage } catch { return }
      if (msg.type === "frame" && msg.data) {
        remoteSize.current = { w: msg.w ?? 1280, h: msg.h ?? 900 }
        setFrame(msg.data)
      } else if (msg.type === "ready") {
        setState("live")
        // Flush a navigation typed while the browser was still starting.
        if (pendingNav.current) {
          socket.send(JSON.stringify({ type: "nav", url: pendingNav.current }))
          pendingNav.current = null
        }
      } else if (msg.type === "url") {
        setPageUrl(msg.url ?? "")
        setPageTitle(msg.title ?? "")
      } else if (msg.type === "cursor") {
        handleCursor(msg)
      } else if (msg.type === "error") {
        setErrorMessage(msg.message ?? "Connection error")
        setState("error")
      }
    }
    socket.onerror = () => { setState((prev) => (prev === "live" ? "error" : prev)) }
    socket.onclose = () => { setState((prev) => (prev === "error" ? prev : "closed")) }
    return () => {
      wsRef.current = null
      try { socket.close() } catch { /* gone */ }
    }
  }, [sessionId, generation])

  // Address bar follows the page unless the user is editing it.
  useEffect(() => { if (!addressFocused) setAddressDraft(pageUrl) }, [pageUrl, addressFocused])

  /** Displayed-pixel to remote-CSS-pixel coordinates. */
  const remoteCoords = (event: { clientX: number; clientY: number }) => {
    const img = screenRef.current
    if (!img) return null
    const rect = img.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return null
    const x = ((event.clientX - rect.left) / rect.width) * remoteSize.current.w
    const y = ((event.clientY - rect.top) / rect.height) * remoteSize.current.h
    if (x < 0 || y < 0 || x > remoteSize.current.w || y > remoteSize.current.h) return null
    return { x: Math.round(x), y: Math.round(y) }
  }

  const navigate = (value: string) => {
    if (!value.trim()) return
    const socket = wsRef.current
    if (socket && socket.readyState === WebSocket.OPEN && state === "live") {
      sendJson({ type: "nav", url: value.trim() })
    } else {
      pendingNav.current = value.trim() // sent as soon as the browser is ready
    }
  }

  const onScreenKeyDown = (event: React.KeyboardEvent) => {
    if (SPECIAL_KEYS.has(event.key)) {
      event.preventDefault()
      sendJson({ type: "key", key: event.key, code: event.code, keyCode: KEY_CODES[event.key] ?? 0 })
    } else if (event.key.length === 1 && !event.metaKey && !event.ctrlKey) {
      event.preventDefault()
      sendJson({ type: "text", text: event.key })
    }
  }

  const live = state === "live"

  return (
    <div ref={rootRef}
      className="relative flex flex-col h-full min-h-0 rounded-xl border border-sc-border bg-sc-surface overflow-hidden"
      style={agentRunning ? { animation: "sc-breathe 2.6s ease-in-out infinite" } : undefined}>
      <style>{`
        @keyframes sc-cursor-ripple { 0% { transform: scale(0.4); opacity: 0.55; } 100% { transform: scale(2.4); opacity: 0; } }
        @keyframes sc-cursor-pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.55; } }
        @keyframes sc-cursor-glow { 0%,100% { opacity: 0.55; transform: scale(0.9); } 50% { opacity: 0.95; transform: scale(1.15); } }
        @keyframes sc-breathe {
          0%,100% { box-shadow: 0 0 0 1px rgba(96,165,250,0.35), 0 0 10px 0 rgba(96,165,250,0.20); }
          50%     { box-shadow: 0 0 0 2px rgba(96,165,250,0.90), 0 0 24px 4px rgba(96,165,250,0.55); }
        }
        @keyframes sc-bubble-breathe { 0%,100% { opacity: 0.9; } 50% { opacity: 1; } }
      `}</style>

      {/* "Computer use in progress" bubble - the agent is driving the sandboxed
          browser right now. */}
      {agentRunning && (
        <div className="pointer-events-none absolute left-1/2 top-11 z-40 -translate-x-1/2">
          <div className="flex items-center gap-1.5 rounded-full border border-blue-400/50 bg-blue-500/90 px-3 py-1 text-[11px] font-medium text-white shadow-lg backdrop-blur-sm"
            style={{ animation: "sc-bubble-breathe 2.6s ease-in-out infinite" }}>
            <Loader2 size={11} className="animate-spin" />
            The agent is using your sandboxed browser
          </div>
        </div>
      )}

      {/* Toolbar */}
      <div className="flex items-center gap-1 px-2 py-1.5 border-b border-sc-border shrink-0">
        <button onClick={() => sendJson({ type: "back" })} disabled={!live} title="Back"
          className="p-1.5 rounded-md text-sc-muted hover:text-white hover:bg-sc-hover disabled:opacity-40 min-h-[30px]">
          <ArrowLeft size={14} />
        </button>
        <button onClick={() => sendJson({ type: "forward" })} disabled={!live} title="Forward"
          className="p-1.5 rounded-md text-sc-muted hover:text-white hover:bg-sc-hover disabled:opacity-40 min-h-[30px]">
          <ArrowRight size={14} />
        </button>
        <button onClick={() => sendJson({ type: "reload" })} disabled={!live} title="Reload"
          className="p-1.5 rounded-md text-sc-muted hover:text-white hover:bg-sc-hover disabled:opacity-40 min-h-[30px]">
          <RotateCw size={13} />
        </button>
        <div className="flex-1 min-w-0 flex items-center gap-1.5 bg-sc-elevated border border-sc-border-strong rounded-lg px-2.5 py-1.5 focus-within:border-sc-accent">
          <Globe size={12} className={`shrink-0 ${live ? "text-emerald-400" : "text-sc-dim"}`} />
          <input
            ref={addressRef}
            value={addressDraft}
            onChange={(event) => setAddressDraft(event.target.value)}
            onFocus={(event) => { setAddressFocused(true); event.target.select() }}
            onBlur={() => setAddressFocused(false)}
            onKeyDown={(event) => { if (event.key === "Enter") { navigate(addressDraft); (event.target as HTMLInputElement).blur() } }}
            placeholder="Enter a URL or search…"
            spellCheck={false} autoCapitalize="off" autoCorrect="off"
            className="flex-1 min-w-0 bg-transparent text-[16px] md:text-xs text-sc-text-bright placeholder:text-sc-dim focus:outline-none font-mono" />
        </div>
        {/* Live action caption: the agent's current move, in real time. */}
        {agentRunning && agentCursor?.label && (
          <span className="hidden md:flex items-center gap-1.5 text-[10px] text-sc-accent shrink-0 max-w-[220px]" title={agentCursor.label}>
            <Loader2 size={11} className="animate-spin shrink-0" /> <span className="truncate">{agentCursor.label}</span>
          </span>
        )}
        {agentRunning && !agentCursor?.label && (
          <span className="hidden sm:flex items-center gap-1.5 text-[10px] text-sc-accent shrink-0 pr-1" title="The agent is driving this browser">
            <Loader2 size={11} className="animate-spin" /> agent driving
          </span>
        )}
        {/* Toggle the synthetic agent-cursor overlay. */}
        <button onClick={() => setShowAgentCursor((v) => !v)} title={showAgentCursor ? "Hide the agent cursor" : "Show the agent cursor"}
          className={`p-1.5 rounded-md shrink-0 min-h-[30px] flex items-center gap-1 ${showAgentCursor ? "text-sc-accent" : "text-sc-dim hover:text-white"}`}>
          <Sparkles size={13} />
          {showAgentCursor ? <Eye size={12} /> : <EyeOff size={12} />}
        </button>
      </div>

      {/* Screen */}
      <div className="flex-1 min-h-0 bg-black flex items-start justify-center overflow-auto relative">
        {frame ? (
          <img
            ref={screenRef}
            src={`data:image/jpeg;base64,${frame}`}
            alt={pageTitle || "live browser"}
            draggable={false}
            tabIndex={0}
            onKeyDown={onScreenKeyDown}
            onPointerDown={(event) => {
              (event.currentTarget as HTMLImageElement).focus()
              const coords = remoteCoords(event)
              if (coords) sendJson({ type: "click", ...coords })
            }}
            onPointerMove={(event) => {
              if (isMobile) return
              const now = Date.now()
              if (now - lastMove.current < 90) return
              lastMove.current = now
              const coords = remoteCoords(event)
              if (coords) sendJson({ type: "move", ...coords })
            }}
            onWheel={(event) => {
              const coords = remoteCoords(event) ?? { x: remoteSize.current.w / 2, y: remoteSize.current.h / 2 }
              sendJson({ type: "wheel", ...coords, dy: Math.round(event.deltaY) })
            }}
            className="max-w-full h-auto select-none outline-none cursor-pointer touch-manipulation"
          />
        ) : (
          <div className="flex flex-col items-center justify-center gap-2 text-sc-muted text-xs h-full py-16">
            {state === "connecting" && (<><Loader2 size={18} className="animate-spin text-sc-accent" /> Starting the browser…</>)}
            {state === "error" && (
              <>
                <p className="text-sc-error">{errorMessage || "The live view lost its connection."}</p>
                <button onClick={() => setGeneration((value) => value + 1)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-sc-border text-sc-muted hover:text-white hover:border-sc-accent text-xs">
                  <RefreshCw size={12} /> Reconnect
                </button>
              </>
            )}
            {state === "closed" && (
              <button onClick={() => setGeneration((value) => value + 1)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-sc-border text-sc-muted hover:text-white hover:border-sc-accent text-xs">
                <RefreshCw size={12} /> Reconnect
              </button>
            )}
          </div>
        )}
      </div>

      {/* Agent cursor overlay: a synthetic pointer that glides (slowed) to the
          agent's next action so the work is visible. Spans the whole LiveView
          so it can also point at the address bar during navigation. */}
      {showAgentCursor && agentCursor && (
        <>
          <div
            className="pointer-events-none absolute z-30"
            style={{
              left: agentCursor.x, top: agentCursor.y,
              transform: "translate(-3px, -2px)",
              transition: "left 650ms cubic-bezier(0.22, 1, 0.36, 1), top 650ms cubic-bezier(0.22, 1, 0.36, 1)",
            }}
          >
            {/* soft glowing halo around the pointer - a blurred accent disc that
                breathes, so the cursor is easy to follow on any page. */}
            <span className="absolute -left-2.5 -top-2 h-9 w-9 rounded-full bg-sc-accent/50 blur-[7px]"
              style={{ animation: "sc-cursor-glow 1.6s ease-in-out infinite" }} />
            {/* click ripple - keyed on the ripple counter so it restarts */}
            {agentCursor.action === "click" && (
              <span key={agentCursor.ripple}
                className="absolute -left-3 -top-3 h-10 w-10 rounded-full border-2 border-sc-accent"
                style={{ animation: "sc-cursor-ripple 600ms ease-out" }} />
            )}
            {/* pointer, with a colored glow drop-shadow layered over a dark one
                for contrast on light and dark pages alike. */}
            <svg width="22" height="22" viewBox="0 0 24 24" className="relative drop-shadow-[0_0_5px_rgba(96,165,250,0.95)] drop-shadow-[0_1px_2px_rgba(0,0,0,0.7)]"
              style={{ animation: agentCursor.action === "type" ? "sc-cursor-pulse 900ms ease-in-out infinite" : undefined }}>
              <path d="M5 3l14 7-6 2-2 6-6-15z" fill="#fff" stroke="#0b0b0b" strokeWidth="1.2" strokeLinejoin="round" />
            </svg>
            {/* caption chip */}
            {agentCursor.label && (
              <div className="absolute left-5 top-4 whitespace-nowrap rounded-md bg-sc-accent/90 px-2 py-0.5 text-[10px] font-medium text-white shadow-lg max-w-[240px] truncate">
                {agentCursor.label}
              </div>
            )}
          </div>
        </>
      )}

      {/* Mobile type bar: on-screen keyboards cannot key into the remote page
          directly, so text is composed here and sent with Enter. */}
      {isMobile && live && (
        <div className="flex items-center gap-1.5 px-2 py-1.5 border-t border-sc-border shrink-0"
          style={{ paddingBottom: "max(env(safe-area-inset-bottom), 6px)" }}>
          <input
            value={typeDraft}
            onChange={(event) => setTypeDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && typeDraft) {
                sendJson({ type: "text", text: typeDraft })
                sendJson({ type: "key", key: "Enter", code: "Enter", keyCode: 13 })
                setTypeDraft("")
              }
            }}
            placeholder="Type into the page (tap a field first)…"
            className="flex-1 min-w-0 bg-sc-elevated border border-sc-border-strong rounded-lg px-2.5 py-2 text-[16px] text-sc-text-bright placeholder:text-sc-dim focus:outline-none focus:border-sc-accent" />
          <button
            onClick={() => {
              if (!typeDraft) return
              sendJson({ type: "text", text: typeDraft })
              sendJson({ type: "key", key: "Enter", code: "Enter", keyCode: 13 })
              setTypeDraft("")
            }}
            title="Send to the page"
            className="p-2.5 rounded-lg bg-sc-accent text-white shrink-0">
            <CornerDownLeft size={15} />
          </button>
        </div>
      )}
    </div>
  )
}
