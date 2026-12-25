import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "node:http";
import { verifyToken, isAuthEnabled } from "./auth.js";
import { childLogger } from "./observability/pino-logger.js";
import type { WsEvent } from "../types/index.js";

const wsLog = childLogger({ component: "websocket" });

let wssInstance: WebSocketServer | null = null;

// C4: Track which clients have authenticated via first-message auth.
// Unauthenticated clients are not added to the broadcast set.
const authedClients = new WeakSet<WebSocket>();
// H6: Track liveness for ping/pong heartbeat.
const aliveClients = new WeakMap<WebSocket, boolean>();

function createWebSocketServer(server: Server): WebSocketServer {
  const wss = new WebSocketServer({ server, path: "/ws" });

  wss.on("connection", (ws, req) => {
    // AUTHENTICATE ON CONNECT (auth-hardening): the upgrade request carries
    // the session cookie (same-origin browsers) or a ?token= query param.
    // A valid credential here admits the socket immediately; otherwise we
    // fall back to the legacy first-message auth with a hard 5s deadline,
    // and the connection is closed if it never authenticates. There is no
    // unauthenticated path: setup-mode (auth not enabled yet) sockets are
    // refused outright.
    if (!isAuthEnabled()) {
      ws.close(4001, "Authentication not configured");
      return;
    }

    const cookieHeader = String(req.headers.cookie ?? "");
    const cookieToken = /(?:^|;\s*)sandcastles_token=([^;]+)/.exec(cookieHeader)?.[1] ?? "";
    const queryToken = /[?&]token=([^&]+)/.exec(req.url ?? "")?.[1] ?? "";
    let connectAuthed = false;
    for (const candidate of [cookieToken, queryToken]) {
      if (!candidate) continue;
      try {
        verifyToken(decodeURIComponent(candidate));
        connectAuthed = true;
        break;
      } catch { /* try next */ }
    }

    if (connectAuthed) {
      authedClients.add(ws);
      aliveClients.set(ws, true);
      ws.send(JSON.stringify({ type: "auth_ok" }));
    } else {
      // C4: Require auth as first message within 5 s.
      const authTimer = setTimeout(() => {
        if (!authedClients.has(ws)) ws.close(4001, "Authentication timeout");
      }, 5000);

      const onFirstMessage = (raw: Buffer | string) => {
        if (authedClients.has(ws)) return;
        try {
          const msg = JSON.parse(String(raw)) as { type?: string; token?: string };
          if (msg.type === "auth" && typeof msg.token === "string") {
            verifyToken(msg.token);
            authedClients.add(ws);
            aliveClients.set(ws, true);
            clearTimeout(authTimer);
            ws.send(JSON.stringify({ type: "auth_ok" }));
          } else {
            ws.close(4001, "Send auth message first");
          }
        } catch {
          // fire-and-forget
          ws.close(4001, "Invalid or expired token");
        }
      };
      ws.on("message", onFirstMessage);
    }

    ws.on("pong", () => { aliveClients.set(ws, true); });
    ws.on("error", (err) => {
      wsLog.error({ err }, "WebSocket client error");
    });
  });

  // H6: Ping every 30 s. Terminate clients that missed the last ping.
  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (aliveClients.get(client) === false) { client.terminate(); continue; }
      aliveClients.set(client, false);
      client.ping();
    }
  }, 30_000);
  wss.on("close", () => clearInterval(heartbeat));

  wsLog.info("WebSocket server initialized at /ws");
  return wss;
}

function broadcast(wss: WebSocketServer, event: WsEvent): void {
  const data = JSON.stringify(event);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && authedClients.has(client)) {
      client.send(data);
    }
  }
}

export function initWebSocket(server: Server): WebSocketServer {
  wssInstance = createWebSocketServer(server);
  return wssInstance;
}

// In-process event subscribers. The Telegram bot (and any future
// in-process consumer) attaches a callback here so it can react to
// the same events the dashboard's WebSocket clients receive. Runs
// SYNCHRONOUSLY alongside the WS broadcast - same process, same
// loop, so the bot doesn't have to round-trip through its own
// WebSocket client.
type WsEventSubscriber = (event: WsEvent) => void;
const inProcessSubscribers = new Set<WsEventSubscriber>();

/** Subscribe to every WS event broadcast from this process. Returns
 *  an unsubscribe handle. Errors thrown from the callback are caught
 *  + logged so a misbehaving subscriber can't break the broadcast
 *  loop for everyone else. */
export function subscribeToEvents(callback: WsEventSubscriber): () => void {
  inProcessSubscribers.add(callback);
  return () => { inProcessSubscribers.delete(callback); };
}

/** Test seam - wipe every subscriber. */
export function _resetWsSubscribers(): void {
  inProcessSubscribers.clear();
}

export function broadcastEvent(event: WsEvent): void {
  if (wssInstance) broadcast(wssInstance, event);
  // Notify in-process subscribers AFTER the WS broadcast so any
  // exception from a subscriber can't block delivery to dashboard
  // clients.
  for (const sub of inProcessSubscribers) {
    try { sub(event); }
    catch (err) {
      wsLog.warn({ err }, "in-process subscriber threw - continuing");
    }
  }
}
