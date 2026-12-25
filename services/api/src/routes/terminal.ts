/**
 * Terminal gateway - server-side WebSocket that bridges an in-browser
 * xterm.js terminal to the EXISTING SandCastles CLI REPL running in a
 * pseudo-terminal. The browser is a thin emulator: every REPL behavior
 * (welcome banner, spinner, sand palette, layout rules, slash commands,
 * Plan/Act badges) is produced by the unmodified `sandcastles` CLI binary
 * inside the PTY and streamed verbatim over this socket. No REPL logic is
 * reimplemented here.
 *
 * Path: /v1/terminal/ws
 *
 * Wire protocol
 *   client -> server (always JSON text frames):
 *     - first frame: { type: "auth", token: "<jwt>", cols?, rows? }
 *     - { type: "input",  data: "<keystrokes>" }   forwarded to PTY stdin
 *     - { type: "resize", cols: <n>, rows: <n> }   forwarded to PTY
 *   server -> client:
 *     - JSON text:  { type: "ready" }              after auth + PTY spawn
 *     - binary:     raw PTY stdout bytes            (xterm writes verbatim)
 *     - JSON text:  { type: "exit",  code: <n> }    CLI process exited
 *     - JSON text:  { type: "error", message }      auth / cap / spawn error
 *
 * Output is sent as BINARY frames and control as JSON TEXT frames so the
 * two can never be confused (a PTY byte stream can contain anything).
 *
 * Auth inheritance (no CLI change): the dashboard JWT arrives in the auth
 * frame and is verified here with the SAME verifyToken() every other route
 * uses. The validated token is then written to a per-session private
 * ~/.sandcastles/token, and the CLI is pointed at the local API via
 * SANDCASTLES_API_URL - so the REPL's startup verify succeeds and it opens
 * already authenticated, skipping the PIN. The token is never embedded in
 * code and the per-session HOME is removed on disconnect.
 *
 * Multi-path coexistence: the legacy /ws WebSocketServer (lib/websocket.ts)
 * is path-bound and aborts non-/ws upgrades with HTTP 400. We use the same
 * noServer + manual-upgrade + write/destroy-suppression technique proven by
 * the Sandy voice gateway (routes/voice-live.ts) so /v1/terminal/ws coexists
 * with /ws and /v1/voice/live on one HTTP server. mountTerminalWs() MUST be
 * called before initWebSocket() (see index.ts).
 */
import { WebSocketServer, WebSocket, type RawData } from "ws"
import type { Server } from "node:http"
import type { Socket } from "node:net"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import nodePty from "@homebridge/node-pty-prebuilt-multiarch"
import { verifyToken, isAuthEnabled, isAuthRequired } from "../lib/auth.js"
import { logEvent } from "../lib/observability/logger.js"

const TERMINAL_PATH = "/v1/terminal/ws"

// Default ON; operators can disable the in-browser terminal with
// SANDCASTLES_TERMINAL_ENABLED=0 without touching code.
const ENABLED = (process.env.SANDCASTLES_TERMINAL_ENABLED ?? "1") !== "0"

// Single-user system - a small fixed ceiling. Each session is one Node CLI
// process (~80 MB) inside the 6 GiB API container; 3 leaves ample headroom.
const MAX_SESSIONS = Number(process.env.SANDCASTLES_TERMINAL_MAX_SESSIONS ?? "3") || 3

// The CLI is bind-mounted into the API container at /app/cli (read-only),
// mirroring the existing skills/projects mounts. Entry resolves from there.
const CLI_ROOT = process.env.SANDCASTLES_CLI_ROOT ?? "/app/cli"
const CLI_ENTRY = process.env.SANDCASTLES_CLI_ENTRY ?? join(CLI_ROOT, "dist", "sandcastles.js")

// Plain-HTTP loopback inside this container - no TLS, no cert prompt. The
// CLI's default of :3100 is the lxc-host-exposed port and is wrong from
// inside the container, so we always set it explicitly.
const LOCAL_API_URL = process.env.SANDCASTLES_LOCAL_API_URL ?? `http://localhost:${process.env.PORT ?? "3000"}`

let activeSessions = 0

interface IPtyLike {
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  onData(cb: (data: string) => void): void
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void
}

function clampDim(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v)
  if (!Number.isFinite(n) || n < 1) return fallback
  return Math.min(1000, Math.floor(n))
}

export function mountTerminalWs(server: Server): WebSocketServer | null {
  if (!ENABLED) {
    console.log(JSON.stringify({
      timestamp: new Date().toISOString(),
      msg: "terminal WS NOT mounted (SANDCASTLES_TERMINAL_ENABLED=0)",
    }))
    return null
  }

  // noServer:true + manual upgrade routing - identical technique to the
  // Sandy voice gateway. The path-bound /ws server (registered later by
  // initWebSocket) aborts non-/ws upgrades with HTTP 400; we claim our
  // path first and neutralise that abort for the rest of the synchronous
  // upgrade dispatch. perMessageDeflate is disabled to avoid the Node ws
  // client "RSV1 must be clear" negotiation trip (browsers are unaffected).
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false })

  const myUpgradeHandler = (req: { url?: string }, socket: Socket, head: Buffer): void => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost")
      if (url.pathname !== TERMINAL_PATH) return

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      wss.handleUpgrade(req as any, socket, head, (ws) => {
        wss.emit("connection", ws, req)
      })

      // Neutralise the legacy /ws listener's abortHandshake(socket, 400),
      // which would otherwise interleave raw "HTTP/1.1 400" bytes into our
      // freshly-upgraded socket (Chrome reads them as a malformed frame and
      // closes 1006). One-shot filters, restored on the next tick.
      const origWrite = socket.write.bind(socket) as typeof socket.write
      const origDestroy = socket.destroy.bind(socket) as typeof socket.destroy
      const origEnd = socket.end.bind(socket) as typeof socket.end
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(socket as any).write = (chunk: unknown, ...rest: unknown[]) => {
        if (typeof chunk === "string" && chunk.startsWith("HTTP/")) return true
        if (Buffer.isBuffer(chunk) && chunk.length >= 5 && chunk.subarray(0, 5).toString() === "HTTP/") return true
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (origWrite as any)(chunk, ...rest)
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(socket as any).destroy = () => socket
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(socket as any).end = () => socket
      process.nextTick(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(socket as any).write = origWrite
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(socket as any).destroy = origDestroy
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ;(socket as any).end = origEnd
      })
    } catch {
      // Malformed URL - leave the socket for other handlers.
    }
  }
  server.on("upgrade", myUpgradeHandler)

  wss.on("connection", (ws: WebSocket) => {
    const sessionId = Math.random().toString(36).slice(2, 10)
    let authed = false
    let closed = false
    let counted = false
    let pty: IPtyLike | null = null
    let homeDir: string | null = null

    const authTimer = setTimeout(() => {
      if (!authed && isAuthEnabled()) {
        try { ws.send(JSON.stringify({ type: "error", message: "Authentication timeout" })) } catch { /* ignore */ }
        try { ws.close(4001, "Authentication timeout") } catch { /* ignore */ }
      }
    }, 5000)

    const teardown = (reason: string) => {
      if (closed) return
      closed = true
      clearTimeout(authTimer)
      if (pty) { try { pty.kill() } catch { /* ignore */ } pty = null }
      if (counted) { counted = false; activeSessions = Math.max(0, activeSessions - 1) }
      if (homeDir) { try { rmSync(homeDir, { recursive: true, force: true }) } catch { /* ignore */ } homeDir = null }
      try { ws.close() } catch { /* ignore */ }
      logEvent("info", "terminal", `terminalWS: closed sid=${sessionId} reason=${reason} active=${activeSessions}`)
    }

    const startCli = (token: string, cols: number, rows: number) => {
      // Per-session private HOME so the inherited token + REPL history never
      // collide between sessions and are removed on disconnect.
      homeDir = mkdtempSync(join(tmpdir(), "sc-term-"))
      const cfgDir = join(homeDir, ".sandcastles")
      mkdirSync(cfgDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(cfgDir, "token"), token, { mode: 0o600 })
      // New terminal sessions default to Act mode (the CLI defaults to Plan on
      // a fresh HOME). Pre-seed the per-session mode file; this is terminal-only
      // and does not change the CLI's behavior for any other invocation.
      writeFileSync(
        join(cfgDir, "mode.json"),
        JSON.stringify({ mode: "act", lastChanged: new Date().toISOString() }) + "\n",
        { mode: 0o600 },
      )

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: homeDir,
        SANDCASTLES_API_URL: LOCAL_API_URL,
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        FORCE_COLOR: "3",
      }

      try {
        pty = nodePty.spawn(process.execPath, [CLI_ENTRY], {
          name: "xterm-256color",
          cols,
          rows,
          cwd: CLI_ROOT,
          env,
        }) as unknown as IPtyLike
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        logEvent("error", "terminal", `terminalWS: PTY spawn failed sid=${sessionId}: ${message}`)
        try { ws.send(JSON.stringify({ type: "error", message: "Failed to start terminal" })) } catch { /* ignore */ }
        teardown("spawn-error")
        return
      }

      try { ws.send(JSON.stringify({ type: "ready" })) } catch { /* ignore */ }

      pty.onData((data: string) => {
        if (ws.readyState === WebSocket.OPEN) {
          try { ws.send(Buffer.from(data, "utf8")) } catch { /* ignore */ }
        }
      })
      pty.onExit(({ exitCode }) => {
        if (ws.readyState === WebSocket.OPEN) {
          try { ws.send(JSON.stringify({ type: "exit", code: exitCode })) } catch { /* ignore */ }
        }
        teardown(`cli-exit code=${exitCode}`)
      })
      logEvent("info", "terminal", `terminalWS: CLI spawned sid=${sessionId} ${cols}x${rows} active=${activeSessions}`)
    }

    ws.on("message", (raw: RawData, isBinary: boolean) => {
      // ----- Pre-auth: the only accepted frame is { type:"auth", token } -----
      if (!authed) {
        let msg: { type?: string; token?: string; cols?: unknown; rows?: unknown }
        try { msg = JSON.parse(raw.toString()) } catch { try { ws.close(4001, "Invalid auth frame") } catch { /* ignore */ } return }

        if (msg.type !== "auth") {
          if (isAuthEnabled() && isAuthRequired()) { try { ws.close(4001, "Send auth message first") } catch { /* ignore */ } return }
        }
        if (isAuthEnabled() && isAuthRequired()) {
          if (typeof msg.token !== "string") { try { ws.close(4001, "Missing token") } catch { /* ignore */ } return }
          try { verifyToken(msg.token) } catch {
            try { ws.send(JSON.stringify({ type: "error", message: "Invalid or expired token" })) } catch { /* ignore */ }
            try { ws.close(4001, "Invalid or expired token") } catch { /* ignore */ }
            return
          }
        }

        if (activeSessions >= MAX_SESSIONS) {
          try { ws.send(JSON.stringify({ type: "error", message: `Too many terminal sessions open (max ${MAX_SESSIONS}). Close one and reconnect.` })) } catch { /* ignore */ }
          try { ws.close(4003, "Session cap reached") } catch { /* ignore */ }
          logEvent("warn", "terminal", `terminalWS: rejected sid=${sessionId} - session cap ${MAX_SESSIONS} reached`)
          return
        }

        authed = true
        counted = true
        activeSessions++
        clearTimeout(authTimer)
        // When auth is disabled (initial setup) there is no token to inherit;
        // the CLI will run its own PIN/login flow inside the terminal.
        const token = typeof msg.token === "string" ? msg.token : ""
        startCli(token, clampDim(msg.cols, 80), clampDim(msg.rows, 24))
        return
      }

      // ----- Post-auth: control frames (JSON text) or raw input -----
      if (!isBinary) {
        let msg: { type?: string; data?: unknown; cols?: unknown; rows?: unknown }
        try { msg = JSON.parse(raw.toString()) } catch { return }
        if (msg.type === "input" && typeof msg.data === "string") { pty?.write(msg.data); return }
        if (msg.type === "resize") { try { pty?.resize(clampDim(msg.cols, 80), clampDim(msg.rows, 24)) } catch { /* ignore */ } return }
        return
      }
      // Binary frame (raw keystrokes) - forward verbatim to PTY stdin.
      pty?.write(raw.toString())
    })

    ws.on("close", () => teardown("client-closed"))
    ws.on("error", (err) => teardown(`ws-error: ${err.message}`))
  })

  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    msg: `terminal WS mounted at ${TERMINAL_PATH}`,
    maxSessions: MAX_SESSIONS,
    cliEntry: CLI_ENTRY,
  }))
  return wss
}
