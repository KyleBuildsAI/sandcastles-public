/**
 * Browser live gateway - the "real web browser built in". A WebSocket at
 * /v1/browser/live streams the session's Chromium screen (CDP screencast
 * JPEG frames) to the dashboard and forwards the user's clicks, typing,
 * scrolling, and navigation back into the page. The live view and the
 * browser agent share the same Chromium tab, so the user can watch the
 * agent work or drive the page by hand.
 *
 * Wire protocol
 *   client -> server (JSON text frames):
 *     - first frame: { type: "auth", token: "<jwt>", session: "<sessionId>" }
 *     - { type: "nav", url }            navigate (scheme added, non-URLs searched)
 *     - { type: "back" } / { type: "forward" } / { type: "reload" }
 *     - { type: "click", x, y, button? }        page CSS-pixel coordinates
 *     - { type: "move", x, y }                  hover (client-throttled)
 *     - { type: "wheel", x, y, dy }             scroll
 *     - { type: "text", text }                  insert printable text
 *     - { type: "key", key, code?, keyCode? }   special keys (Enter, Tab, ...)
 *     - { type: "viewport", x, y }              phone-sized page while viewing (restored on close)
 *   server -> client (JSON text frames):
 *     - { type: "ready", w, h }                 after auth + screencast start
 *     - { type: "frame", data, w, h }           base64 JPEG screen frame
 *     - { type: "url", url, title }             top-frame navigation update
 *     - { type: "error", message }
 *
 * Mount uses the proven noServer + manual-upgrade + write/destroy-suppression
 * technique (see routes/terminal.ts); mountBrowserLiveWs() MUST be called
 * before initWebSocket() in index.ts.
 */
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { Server } from "node:http";
import type { Socket } from "node:net";
import { verifyToken, isAuthEnabled, isAuthRequired } from "../lib/auth.js";
import { logEvent } from "../lib/observability/logger.js";
import { ensureBrowser, Cdp, reapIdleBrowserContainers } from "../lib/browser-agent/cdp.js";
import { onCursor } from "../lib/browser-agent/cursor-bus.js";
import { query } from "../lib/db.js";
import { redeemLiveTicket } from "../lib/browser-agent/live-tickets.js";

const LIVE_PATH = "/v1/browser/live";
const VIEW_W = 1280;
const VIEW_H = 900;

// Sessions with an open live view - never idle-reaped while being watched.
const liveViewers = new Set<string>();

/** Schedule periodic reaping of abandoned browser containers. */
export function startBrowserReaper(): void {
  const tick = () => {
    void reapIdleBrowserContainers(() => new Set(liveViewers)).catch(() => { /* best effort */ });
  };
  setInterval(tick, 15 * 60 * 1000).unref();
  setTimeout(tick, 60 * 1000).unref(); // one pass a minute after boot
}

/** Turn address-bar input into a navigable URL (search when it is not one). */
function toUrl(input: string): string {
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[\w-]+(\.[\w-]+)+(\/|$|\?)/.test(trimmed)) return `https://${trimmed}`;
  return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
}

interface ClientMessage {
  type: string;
  token?: string; session?: string;
  url?: string;
  x?: number; y?: number; dy?: number; button?: string;
  text?: string; key?: string; code?: string; keyCode?: number;
}

export function mountBrowserLiveWs(server: Server): void {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

  const upgradeHandler = (req: { url?: string }, socket: Socket, head: Buffer): void => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (url.pathname !== LIVE_PATH) return;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      wss.handleUpgrade(req as any, socket, head, (ws) => { wss.emit("connection", ws, req); });
      // Suppress the path-bound /ws server's abortHandshake bytes (see terminal.ts).
      const origWrite = socket.write.bind(socket) as typeof socket.write;
      const origDestroy = socket.destroy.bind(socket) as typeof socket.destroy;
      const origEnd = socket.end.bind(socket) as typeof socket.end;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (socket as any).write = (chunk: unknown, ...rest: unknown[]) => {
        if (typeof chunk === "string" && chunk.startsWith("HTTP/")) return true;
        if (Buffer.isBuffer(chunk) && chunk.length >= 5 && chunk.subarray(0, 5).toString() === "HTTP/") return true;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return (origWrite as any)(chunk, ...rest);
      };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (socket as any).destroy = () => socket;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (socket as any).end = () => socket;
      process.nextTick(() => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (socket as any).write = origWrite;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (socket as any).destroy = origDestroy;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (socket as any).end = origEnd;
      });
    } catch { /* malformed URL - not ours */ }
  };
  server.on("upgrade", upgradeHandler);

  wss.on("connection", (ws: WebSocket, req: { headers?: Record<string, string | string[] | undefined> }) => {
    let authed = false;
    let closed = false;
    let cdp: Cdp | null = null;
    let viewerId: string | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let unsubCursor: (() => void) | null = null;
    let resized = false;

    // The dashboard authenticates with an httpOnly cookie (C5); the browser
    // sends it on the upgrade request automatically. The auth frame's token
    // field is a fallback for non-cookie clients.
    const cookieHeader = String(req?.headers?.cookie ?? "");
    const cookieToken = /(?:^|;\s*)sandcastles_token=([^;]+)/.exec(cookieHeader)?.[1] ?? "";

    const sendJson = (payload: Record<string, unknown>) => {
      if (ws.readyState === WebSocket.OPEN) { try { ws.send(JSON.stringify(payload)); } catch { /* gone */ } }
    };
    const fail = (message: string, code = 4000) => {
      sendJson({ type: "error", message });
      try { ws.close(code, message.slice(0, 100)); } catch { /* gone */ }
    };

    const authTimer = setTimeout(() => {
      if (!authed) fail("Authentication timeout", 4001);
    }, 5000);

    const teardown = () => {
      if (closed) return;
      closed = true;
      clearTimeout(authTimer);
      if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
      if (unsubCursor) { unsubCursor(); unsubCursor = null; }
      if (viewerId) { liveViewers.delete(viewerId); viewerId = null; }
      if (cdp) {
        // The desktop layout comes back before the connection closes, or the agent keeps working on a phone-sized page.
        const done = cdp;
        cdp = null;
        const restore = resized ? done.page("Emulation.clearDeviceMetricsOverride").catch(() => { /* browser gone */ }) : Promise.resolve();
        void Promise.all([restore, done.page("Page.stopScreencast").catch(() => { /* already stopping */ })]).finally(() => done.close());
      }
      try { ws.close(); } catch { /* gone */ }
    };

    const start = async (token: string, sessionId: string) => {
      // Mirror the REST authMiddleware exactly: optional-PIN (enabled but
      // not required) means anonymous access is allowed everywhere.
      if (isAuthEnabled() && isAuthRequired()) {
        // A single-use ticket from the Sandy app opens only the session it was issued for.
        let valid = redeemLiveTicket(token, sessionId);
        for (const candidate of [token, cookieToken]) {
          if (!candidate) continue;
          try { verifyToken(decodeURIComponent(candidate)); valid = true; break; } catch { /* try next */ }
        }
        if (!valid) { fail("Invalid token", 4003); return; }
      }
      const exists = await query("SELECT 1 FROM browser_sessions WHERE id = $1", [sessionId]).catch(() => null);
      if (!exists || exists.rows.length === 0) { fail("Unknown browser session", 4004); return; }
      authed = true;
      clearTimeout(authTimer);
      // Mark this session as actively watched and keep it fresh, so the idle
      // reaper never stops a browser someone is looking at.
      viewerId = sessionId;
      liveViewers.add(sessionId);
      // Relay the agent's synthetic cursor movements for this session so the
      // live view can animate a pointer over the screencast.
      unsubCursor = onCursor(sessionId, (evt) => sendJson({ type: "cursor", ...evt }));
      const touch = () => query("UPDATE browser_sessions SET updated_at = NOW() WHERE id = $1", [sessionId]).catch(() => { /* best effort */ });
      void touch();
      heartbeat = setInterval(touch, 60_000);

      const base = await ensureBrowser(sessionId);
      cdp = await Cdp.connect(base);

      cdp.onEvent((method, params) => {
        if (method === "Page.screencastFrame") {
          const frame = params as { data?: string; sessionId?: number; metadata?: { deviceWidth?: number; deviceHeight?: number } };
          sendJson({
            type: "frame",
            data: frame.data ?? "",
            w: frame.metadata?.deviceWidth ?? VIEW_W,
            h: frame.metadata?.deviceHeight ?? VIEW_H,
          });
          cdp?.page("Page.screencastFrameAck", { sessionId: frame.sessionId ?? 0 }).catch(() => { /* raced close */ });
        } else if (method === "Page.frameNavigated") {
          const nav = params as { frame?: { parentId?: string; url?: string } };
          if (!nav.frame?.parentId) {
            void cdp?.evaluate<string>("document.title").catch(() => "").then((title) => {
              sendJson({ type: "url", url: nav.frame?.url ?? "", title: title ?? "" });
            });
          }
        }
      });
      cdp.onClose(() => { if (!closed) fail("Browser connection lost", 4010); });

      await cdp.page("Page.startScreencast", {
        format: "jpeg", quality: 60, maxWidth: VIEW_W, maxHeight: VIEW_H, everyNthFrame: 1,
      });
      const url = await cdp.evaluate<string>("location.href").catch(() => "about:blank");
      const title = await cdp.evaluate<string>("document.title").catch(() => "");
      sendJson({ type: "ready", w: VIEW_W, h: VIEW_H });
      sendJson({ type: "url", url, title });
      logEvent("info", "browser-live", `live view attached to session ${sessionId}`);
    };

    const handleInput = async (msg: ClientMessage) => {
      if (!cdp) return;
      switch (msg.type) {
        case "nav":
          if (msg.url) await cdp.page("Page.navigate", { url: toUrl(msg.url) });
          break;
        case "reload":
          await cdp.page("Page.reload");
          break;
        case "viewport": {
          // A phone taking over gets a phone-sized page it can read and tap; teardown restores the desktop layout.
          const width = Math.max(320, Math.min(VIEW_W, Math.round(Number(msg.x ?? 0))));
          const height = Math.max(480, Math.min(1600, Math.round(Number(msg.y ?? 0))));
          await cdp.page("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: true });
          resized = true;
          break;
        }
        case "back":
        case "forward": {
          const history = (await cdp.page("Page.getNavigationHistory")) as
            { currentIndex: number; entries: Array<{ id: number }> };
          const target = history.entries[history.currentIndex + (msg.type === "back" ? -1 : 1)];
          if (target) await cdp.page("Page.navigateToHistoryEntry", { entryId: target.id });
          break;
        }
        case "click": {
          const x = Number(msg.x ?? 0);
          const y = Number(msg.y ?? 0);
          const button = msg.button === "right" ? "right" : "left";
          await cdp.page("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
          await cdp.page("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, clickCount: 1 });
          await cdp.page("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, clickCount: 1 });
          break;
        }
        case "move":
          await cdp.page("Input.dispatchMouseEvent", { type: "mouseMoved", x: Number(msg.x ?? 0), y: Number(msg.y ?? 0), button: "none" });
          break;
        case "wheel":
          await cdp.page("Input.dispatchMouseEvent", {
            type: "mouseWheel", x: Number(msg.x ?? VIEW_W / 2), y: Number(msg.y ?? VIEW_H / 2),
            deltaX: 0, deltaY: Number(msg.dy ?? 0),
          });
          break;
        case "text":
          if (msg.text) await cdp.page("Input.insertText", { text: msg.text });
          break;
        case "key": {
          const key = String(msg.key ?? "");
          if (!key) break;
          const base = { key, code: msg.code ?? key, windowsVirtualKeyCode: Number(msg.keyCode ?? 0), nativeVirtualKeyCode: Number(msg.keyCode ?? 0) };
          if (key === "Enter") {
            await cdp.page("Input.dispatchKeyEvent", { ...base, type: "keyDown", text: "\r", unmodifiedText: "\r" });
          } else {
            await cdp.page("Input.dispatchKeyEvent", { ...base, type: "rawKeyDown" });
          }
          await cdp.page("Input.dispatchKeyEvent", { ...base, type: "keyUp" });
          break;
        }
        default:
          break;
      }
    };

    ws.on("message", (raw: RawData) => {
      let msg: ClientMessage;
      try { msg = JSON.parse(String(raw)) as ClientMessage; } catch { return; }
      if (!authed) {
        if (msg.type === "auth" && msg.session) {
          start(String(msg.token ?? ""), String(msg.session)).catch((e) => {
            logEvent("error", "browser-live", `live start failed: ${e instanceof Error ? e.message : String(e)}`);
            fail(e instanceof Error ? e.message : "Could not start the live browser");
          });
        } else {
          fail("First frame must be auth", 4002);
        }
        return;
      }
      handleInput(msg).catch(() => { /* per-input errors are non-fatal */ });
    });

    ws.on("close", teardown);
    ws.on("error", teardown);
  });

  logEvent("info", "browser-live", `browser live gateway mounted at ${LIVE_PATH}`);
}
