export interface WsEvent {
  type: string
  task_id: string
  data: Record<string, unknown>
  timestamp: string
}

// C4: Token sent as first message after connect, not in the URL.
// C5: Token read from localStorage for the WS auth message (the httpOnly
// cookie isn't accessible from JS, but it RIDES the same-origin upgrade
// request automatically, so the server authenticates this socket ON CONNECT
// from the httpOnly session cookie. The first-message token below is a
// fallback for clients without the cookie (older sessions, scripts); it is
// deliberately NOT in the URL query string where proxies would log it.
export function connectWebSocket(onEvent: (event: WsEvent) => void): WebSocket | null {
  const token = localStorage.getItem("sandcastles_token")

  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
  const ws = new WebSocket(`${protocol}//${window.location.host}/ws`)

  ws.onopen = () => {
    if (token) ws.send(JSON.stringify({ type: "auth", token }))
  }

  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data)
      if (msg.type === "auth_ok") return // handshake ack - not a business event
      onEvent(msg)
    } catch { /* ignore parse errors */ }
  }

  ws.onerror = () => { /* silent */ }

  return ws
}
