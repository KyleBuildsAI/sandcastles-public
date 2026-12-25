import { useEffect, useRef, useState } from "react"
import type { WsEvent } from "../lib/ws"

export function useWebSocket(onEvent: (event: WsEvent) => void): { connected: boolean } {
  const [connected, setConnected] = useState(false)
  const wsRef = useRef<WebSocket | null>(null)
  const onEventRef = useRef(onEvent)

  useEffect(() => {
    onEventRef.current = onEvent
  }, [onEvent])

  // M17: Read token so the effect re-runs when auth changes.
  // Token is OPTIONAL: with the login PIN disabled there is no token in
  // storage and the server auths the connection on arrival (no handshake),
  // so we connect regardless.
  const token = localStorage.getItem("sandcastles_token")

  useEffect(() => {
    let delay = 1000
    let closed = false

    function connect() {
      if (closed) return
      // C4: Token sent as first message, not in URL
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"
      const ws = new WebSocket(`${protocol}//${window.location.host}/ws`)
      wsRef.current = ws

      ws.onopen = () => {
        if (token) ws.send(JSON.stringify({ type: "auth", token }))
        setConnected(true)
        delay = 1000
      }
      ws.onclose = () => {
        setConnected(false)
        if (!closed) {
          setTimeout(connect, delay)
          delay = Math.min(delay * 2, 30000)
        }
      }
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data)
          if (msg.type === "auth_ok") return
          onEventRef.current(msg)
        } catch { /* fire-and-forget: ignore parse errors */ }
      }
      ws.onerror = () => { /* handled by onclose */ }
    }

    connect()
    return () => { closed = true; wsRef.current?.close() }
  }, [token]) // M17: re-establish when token changes

  return { connected }
}
