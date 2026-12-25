/**
 * Terminal - an in-browser xterm.js terminal wired to the EXISTING
 * SandCastles CLI REPL. This page is a thin emulator only: it streams
 * keystrokes to /v1/terminal/ws and renders the bytes the backend sends
 * back. Every visible behavior (banner, spinner, sand palette, layout
 * rules, slash commands, Plan/Act badges) is produced by the unmodified
 * `sandcastles` CLI running in a PTY on the server. No REPL logic lives here.
 *
 * The slash-command dropdown is pure client-side affordance: it watches the
 * keystrokes the user types, and when the current line starts with "/" it
 * shows a filtered menu. Selecting an entry just types that command into the
 * PTY (erase the partial line, send the full command) - the CLI still does
 * all the actual command handling.
 *
 * Protocol (see services/api/src/routes/terminal.ts):
 *   send: { type:"auth", token, cols, rows } | { type:"input", data } | { type:"resize", cols, rows }
 *   recv: binary PTY output  |  JSON { type:"ready" | "exit" | "error" }
 */
import { useCallback, useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { Terminal as XTerm } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"
import "@xterm/xterm/css/xterm.css"
import { TerminalSquare, RotateCw } from "../components/lucide"

type Status = "connecting" | "connected" | "disconnected" | "error"

interface SlashCmd { name: string; desc: string }

// Slash-invokable commands. Mode/privacy controls first (most used), then the
// CLI commands (mirrors the REPL's KNOWN_COMMANDS in cli/src/repl.ts). Any
// entry runs by typing its name with a leading "/"; the CLI strips the slash.
const SLASH_COMMANDS: SlashCmd[] = [
  { name: "/plan", desc: "Switch to Plan mode (read-only, no execution)" },
  { name: "/act", desc: "Switch to Act mode (full execution)" },
  { name: "/mode", desc: "Show the current mode" },
  { name: "/private", desc: "Toggle Private mode (local workstation only)" },
  { name: "/standard", desc: "Privacy off (allow cloud routing)" },
  { name: "/status", desc: "System + auth status" },
  { name: "/help", desc: "Show commands and help" },
  { name: "/assistants", desc: "List assistants" },
  { name: "/skills", desc: "List skills" },
  { name: "/tools", desc: "List tools" },
  { name: "/task", desc: "Submit / manage tasks" },
  { name: "/chat", desc: "Send a chat message" },
  { name: "/ask", desc: "Ask a one-off question" },
  { name: "/schedule", desc: "Manage schedules" },
  { name: "/memory", desc: "Search memory" },
  { name: "/facts", desc: "Search stored facts" },
  { name: "/projects", desc: "List projects" },
  { name: "/cost", desc: "Show cost" },
  { name: "/metrics", desc: "Show metrics" },
  { name: "/models", desc: "List models" },
  { name: "/routing", desc: "Routing configuration" },
  { name: "/integrations", desc: "List integrations" },
  { name: "/mcp", desc: "Manage MCP servers" },
  { name: "/approvals", desc: "Pending approvals" },
  { name: "/logs", desc: "View logs" },
  { name: "/report", desc: "Generate a report" },
  { name: "/experiments", desc: "Experiments" },
  { name: "/autoskill", desc: "AutoSkill candidates" },
  { name: "/workstation", desc: "Workstation status" },
  { name: "/health", desc: "Health checks" },
  { name: "/pin", desc: "Set or change the PIN" },
  { name: "/configure", desc: "Configure the CLI" },
  { name: "/login", desc: "Authenticate" },
  { name: "/logout", desc: "Clear the session" },
  { name: "/exec", desc: "Execute a tool" },
]

// SandCastles terminal palette. Surface bg/fg are the CLI's own colors; the
// ANSI slots map onto the dashboard's brand tokens (sand, verb-cyan,
// completion-green, glyph-gold, error-red).
const SC_THEME = {
  // Transparent so the frosted-glass wrapper (below) shows through - the
  // terminal reads as glassmorphism. Requires allowTransparency on the term.
  background: "rgba(0,0,0,0)",
  // Neutral light foreground to MATCH the rest of the system's text (the app
  // uses ~#fafafa), instead of the old warm cream. The glass is always dark,
  // so a light foreground stays readable in every mode. Cursor/selection are
  // overridden at construction to the live system accent.
  foreground: "#fafafa",
  cursor: "#D4A574",
  cursorAccent: "#1F1B16",
  selectionBackground: "#ffffff33",
  black: "#1F1B16",
  red: "#F87171",
  green: "#7FE3A5",
  yellow: "#E6B800",
  blue: "#4DD0E1",
  magenta: "#C99BE0",
  cyan: "#4DD0E1",
  white: "#F0E8D8",
  brightBlack: "#8A7F70",
  brightRed: "#F87171",
  brightGreen: "#7FE3A5",
  brightYellow: "#E6B800",
  brightBlue: "#4DD0E1",
  brightMagenta: "#C99BE0",
  brightCyan: "#9BE7F0",
  brightWhite: "#FFFFFF",
}

const MONO_STACK = "'JetBrains Mono', 'Fira Code', Menlo, Hack, 'Cascadia Code', ui-monospace, monospace"

interface SlashView {
  open: boolean
  items: SlashCmd[]
  index: number
  // Viewport (fixed) coordinates - the menu is portaled to <body> so the
  // terminal box's overflow:hidden can never clip it.
  left: number
  top: number
  maxHeight: number
  width: number
}
const SLASH_HIDDEN: SlashView = { open: false, items: [], index: 0, left: 0, top: 0, maxHeight: 300, width: 340 }

export default function Terminal() {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const boxRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<XTerm | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const mountedRef = useRef(true)

  // Current input line (user keystrokes since the last Enter) and dropdown
  // state, kept in refs so the once-bound xterm onData handler always reads
  // the latest values. slashView is the render-facing mirror.
  const lineRef = useRef("")
  const slashRef = useRef<{ open: boolean; items: SlashCmd[]; index: number }>({ open: false, items: [], index: 0 })
  const acceptRef = useRef<(run: boolean, idx?: number) => void>(() => {})
  const hoverRef = useRef<(i: number) => void>(() => {})

  const [status, setStatus] = useState<Status>("connecting")
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [slashView, setSlashView] = useState<SlashView>(SLASH_HIDDEN)

  const resetSlash = useCallback(() => {
    lineRef.current = ""
    slashRef.current = { open: false, items: [], index: 0 }
    setSlashView((v) => (v.open ? { ...v, open: false } : v))
  }, [])

  const fitAndResize = useCallback(() => {
    const fit = fitRef.current
    const term = termRef.current
    const ws = wsRef.current
    if (!fit || !term) return
    try { fit.fit() } catch { /* container not laid out yet */ }
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }))
    }
  }, [])

  const connect = useCallback(() => {
    const term = termRef.current
    if (!term) return
    setErrorMsg(null)
    setStatus("connecting")

    const token = localStorage.getItem("sandcastles_token")
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:"
    const ws = new WebSocket(`${proto}//${window.location.host}/v1/terminal/ws`)
    ws.binaryType = "arraybuffer"
    wsRef.current = ws

    ws.onopen = () => {
      // Inherit the dashboard session JWT - the CLI opens pre-authenticated.
      try { fitRef.current?.fit() } catch { /* ignore */ }
      ws.send(JSON.stringify({ type: "auth", token, cols: term.cols, rows: term.rows }))
    }

    ws.onmessage = (ev: MessageEvent) => {
      if (ev.data instanceof ArrayBuffer) {
        term.write(new Uint8Array(ev.data))
        return
      }
      try {
        const msg = JSON.parse(String(ev.data)) as { type?: string; message?: string; code?: number }
        if (msg.type === "ready") {
          setStatus("connected")
          fitAndResize()
          term.focus()
        } else if (msg.type === "exit") {
          setStatus("disconnected")
          resetSlash()
          term.write(`\r\n\x1b[38;2;212;165;116m[ SandCastles session ended ]\x1b[0m\r\n`)
        } else if (msg.type === "error") {
          setStatus("error")
          resetSlash()
          setErrorMsg(msg.message ?? "Terminal error")
        }
      } catch { /* ignore non-JSON text frames */ }
    }

    ws.onclose = () => {
      if (!mountedRef.current) return
      resetSlash()
      setStatus((s) => (s === "error" ? s : "disconnected"))
    }
    ws.onerror = () => {
      if (!mountedRef.current) return
      setStatus("error")
      setErrorMsg((m) => m ?? "Connection failed")
    }
  }, [fitAndResize, resetSlash])

  const reconnect = useCallback(() => {
    try { wsRef.current?.close() } catch { /* ignore */ }
    resetSlash()
    termRef.current?.clear()
    connect()
  }, [connect, resetSlash])

  useEffect(() => {
    mountedRef.current = true
    if (!hostRef.current) return

    // Pull the live system accent so the cursor/selection match the current
    // theme (blue, Volt, tinted, etc.) instead of a fixed gold.
    const accent = getComputedStyle(document.documentElement).getPropertyValue("--color-sc-accent").trim() || "#D4A574"
    const term = new XTerm({
      theme: { ...SC_THEME, cursor: accent, selectionBackground: `${accent}44` },
      fontFamily: MONO_STACK,
      fontSize: 14,
      lineHeight: 1.2,
      cursorBlink: true,
      cursorStyle: "bar",
      scrollback: 5000,
      allowProposedApi: true,
      allowTransparency: true, // lets the transparent theme bg reveal the glass wrapper
      convertEol: false,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(hostRef.current)
    termRef.current = term
    fitRef.current = fit
    try { fit.fit() } catch { /* ignore */ }

    const sendData = (data: string) => {
      const ws = wsRef.current
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "input", data }))
    }

    // Cell pixel size for anchoring the menu. cursorX/Y are public xterm API;
    // the cell dimensions live on an internal service, so guard + fall back.
    const cellDims = (): { w: number; h: number } => {
      try {
        const core = term as unknown as { _core?: { _renderService?: { dimensions?: { css?: { cell?: { width: number; height: number } } } } } }
        const cell = core._core?._renderService?.dimensions?.css?.cell
        return { w: cell?.width ?? 8.4, h: cell?.height ?? 17 }
      } catch { return { w: 8.4, h: 17 } }
    }

    const closeSlash = () => {
      if (slashRef.current.open) {
        slashRef.current = { open: false, items: [], index: 0 }
        setSlashView((v) => ({ ...v, open: false }))
      }
    }

    const openSlash = (items: SlashCmd[]) => {
      const prev = slashRef.current
      const index = prev.open ? Math.min(prev.index, items.length - 1) : 0
      const { w: cellW, h: cellH } = cellDims()
      const rect = boxRef.current?.getBoundingClientRect()
      const PAD = 8 // host has p-2
      // Cursor position in VIEWPORT coordinates (the menu is position:fixed).
      const cvTop = (rect?.top ?? 0) + PAD + (term.buffer.active.cursorY ?? 0) * cellH
      const cvLeft = (rect?.left ?? 0) + PAD + (term.buffer.active.cursorX ?? 0) * cellW
      const vw = window.innerWidth
      const vh = window.innerHeight
      const MENU_W = 340
      const desiredH = Math.min(items.length * 30 + 28, 380)
      const spaceBelow = vh - (cvTop + cellH) - 12
      const spaceAbove = cvTop - 12
      // Prefer dropping DOWN. Flip up only when there is clearly more room
      // above; even then anchor top-down so the start of the list (the mode
      // commands) stays visible - never cut from the top.
      let top: number
      let maxHeight: number
      if (spaceBelow >= 140 || spaceBelow >= spaceAbove) {
        top = cvTop + cellH
        maxHeight = Math.max(96, Math.min(desiredH, spaceBelow))
      } else {
        maxHeight = Math.max(96, Math.min(desiredH, spaceAbove))
        top = Math.max(8, cvTop - maxHeight)
      }
      const left = Math.max(8, Math.min(cvLeft, vw - MENU_W - 8))
      slashRef.current = { open: true, items, index }
      setSlashView({ open: true, items, index, left, top, maxHeight, width: MENU_W })
    }

    const recomputeSlash = () => {
      const line = lineRef.current
      if (line.startsWith("/")) {
        const q = line.toLowerCase()
        const items = SLASH_COMMANDS.filter((c) => c.name.startsWith(q))
        if (items.length > 0) openSlash(items)
        else closeSlash()
      } else {
        closeSlash()
      }
    }

    const moveSlash = (delta: number) => {
      const s = slashRef.current
      if (!s.open || s.items.length === 0) return
      const index = (s.index + delta + s.items.length) % s.items.length
      slashRef.current = { ...s, index }
      setSlashView((v) => ({ ...v, index }))
    }

    const acceptSlash = (run: boolean, idx?: number) => {
      const s = slashRef.current
      const i = idx ?? s.index
      const cmd = s.items[i]
      if (!cmd) { closeSlash(); return }
      // Replace whatever was typed with the chosen command, then optionally run.
      if (lineRef.current.length > 0) sendData("\x7f".repeat(lineRef.current.length))
      sendData(cmd.name)
      lineRef.current = cmd.name
      if (run) { sendData("\r"); lineRef.current = "" }
      closeSlash()
      term.focus()
    }
    acceptRef.current = acceptSlash
    hoverRef.current = (i: number) => {
      const s = slashRef.current
      if (s.open && i >= 0 && i < s.items.length) {
        slashRef.current = { ...s, index: i }
        setSlashView((v) => ({ ...v, index: i }))
      }
    }

    // Track the current line from user keystrokes, then forward to the PTY.
    const applyKey = (data: string) => {
      const code = data.charCodeAt(0)
      if (data === "\r" || data === "\n") lineRef.current = ""
      else if (data === "\x7f" || data === "\b") lineRef.current = lineRef.current.slice(0, -1)
      else if (data === "\x03" || data === "\x15") lineRef.current = "" // Ctrl-C / Ctrl-U
      else if (code === 0x1b) { /* escape sequence (arrows etc.) - leave buffer */ }
      else if (code >= 0x20) lineRef.current += data
      sendData(data)
      // Arrow/navigation escape sequences move the readline cursor, which our
      // simple line model can't track - close the menu rather than drift.
      if (code === 0x1b && data.length > 1) closeSlash()
      else recomputeSlash()
    }

    const dataSub = term.onData((data) => {
      if (slashRef.current.open) {
        if (data === "\x1b[A") { moveSlash(-1); return }   // up
        if (data === "\x1b[B") { moveSlash(1); return }    // down
        if (data === "\t") { acceptSlash(false); return }  // Tab = fill
        if (data === "\r") { acceptSlash(true); return }   // Enter = fill + run
        if (data === "\x1b") { closeSlash(); return }       // Esc = dismiss
        // anything else falls through to normal typing (re-filters the menu)
      }
      applyKey(data)
    })

    const onWinResize = () => fitAndResize()
    window.addEventListener("resize", onWinResize)
    const ro = new ResizeObserver(() => fitAndResize())
    ro.observe(hostRef.current)

    connect()

    return () => {
      mountedRef.current = false
      window.removeEventListener("resize", onWinResize)
      ro.disconnect()
      dataSub.dispose()
      try { wsRef.current?.close() } catch { /* ignore */ }
      wsRef.current = null
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const statusDot =
    status === "connected" ? "bg-[#7FE3A5]"
    : status === "connecting" ? "bg-[#E6B800] animate-pulse"
    : "bg-[#F87171]"
  const statusLabel =
    status === "connected" ? "Connected"
    : status === "connecting" ? "Connecting"
    : status === "error" ? "Error"
    : "Disconnected"

  return (
    <div className="flex flex-col h-[calc(100dvh-7rem)] min-h-[20rem]">
      <div className="flex items-center gap-2 mb-3 shrink-0">
        <TerminalSquare size={18} className="text-[#D4A574]" />
        <h1 className="text-lg font-bold text-white">Terminal</h1>
        <span className="text-xs text-sc-dim">SandCastles CLI</span>
        <div className="ml-auto flex items-center gap-2">
          <span className={`w-2 h-2 rounded-full ${statusDot}`} />
          <span className="text-xs text-sc-muted tabular-nums">{statusLabel}</span>
        </div>
      </div>

      {/* Frosted-glass terminal surface. A LIGHT, mostly-transparent cool tint
          over a strong backdrop blur + saturation, so it reads as clear glass
          (the page shows through, softened) rather than a flat gray slab. A
          bright top sheen + faint inner glow give it the glassy lift. The tint
          is only lightly darkened so terminal text stays readable, but kept
          low-opacity so it never looks gray. xterm bg is transparent. */}
      <div
        ref={boxRef}
        className="relative flex-1 min-h-0 rounded-xl border overflow-hidden"
        style={{
          background:
            "linear-gradient(160deg, color-mix(in srgb, #aeb6d6 12%, transparent), color-mix(in srgb, #0b0d16 24%, transparent))",
          backdropFilter: "saturate(185%) blur(26px) brightness(1.06)",
          WebkitBackdropFilter: "saturate(185%) blur(26px) brightness(1.06)",
          borderColor: "color-mix(in srgb, white 20%, transparent)",
          boxShadow:
            "inset 0 1px 0 0 color-mix(in srgb, white 28%, transparent), inset 0 0 40px 0 color-mix(in srgb, white 6%, transparent), inset 0 -1px 0 0 color-mix(in srgb, black 22%, transparent), 0 14px 44px -14px rgba(0,0,0,0.55)",
        }}
      >
        {/* xterm mounts here */}
        <div ref={hostRef} className="absolute inset-0 p-2" />

        {(status === "disconnected" || status === "error") && (
          <button
            onClick={reconnect}
            className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3 bg-[#1F1B16]/85 backdrop-blur-sm cursor-pointer"
          >
            <RotateCw size={28} className="text-[#D4A574]" />
            <div className="text-sm text-[#F0E8D8] font-medium">
              {status === "error" ? (errorMsg ?? "Terminal error") : "Disconnected"}
            </div>
            <div className="text-xs text-sc-muted">Click to reconnect</div>
          </button>
        )}
      </div>

      {/* Slash-command dropdown - portaled to <body> with position:fixed so the
          terminal box's overflow:hidden never clips it; prefers dropping down. */}
      {slashView.open && slashView.items.length > 0 && createPortal(
        <div
          className="fixed z-50 rounded-lg border border-sc-border-strong bg-[#16120d] shadow-2xl overflow-hidden"
          style={{ left: slashView.left, top: slashView.top, width: slashView.width }}
          // Keep keyboard focus on the terminal so typing keeps filtering.
          onMouseDown={(e) => e.preventDefault()}
        >
          <div className="overflow-y-auto" style={{ maxHeight: Math.max(40, slashView.maxHeight - 28) }}>
            {slashView.items.map((cmd, i) => (
              <button
                key={cmd.name}
                onMouseEnter={() => hoverRef.current(i)}
                onClick={() => acceptRef.current(true, i)}
                className={`w-full text-left flex items-baseline gap-2 px-3 py-1.5 ${
                  i === slashView.index ? "bg-[#4DD0E11a]" : "hover:bg-[#ffffff08]"
                }`}
              >
                <span className="text-[13px] font-medium text-[#D4A574] tabular-nums shrink-0">{cmd.name}</span>
                <span className="text-[11px] text-sc-muted truncate">{cmd.desc}</span>
              </button>
            ))}
          </div>
          <div className="px-3 py-1 border-t border-sc-border-strong text-[10px] text-sc-dim bg-[#0f0c08]">
            ↑↓ navigate · ↵ run · Tab fill · Esc close
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
