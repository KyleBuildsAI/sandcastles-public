/**
 * Cursor bus - a per-session in-process channel that carries the browser
 * agent's *intended* pointer movements to any live-view WebSocket watching the
 * same session. The agent drives the page through the DOM (element.click(),
 * value setters) and never moves a real pointer, so there is nothing to see in
 * the screencast. This bus lets the agent announce "I am about to click here"
 * with the element's on-page coordinates; the live view then animates a
 * synthetic cursor to that spot so the human can watch the work happen.
 *
 * Coordinates are CSS pixels in the page's layout viewport - the same space as
 * the screencast frame's deviceWidth/deviceHeight - so the client maps them the
 * same way it maps its own click coordinates.
 */
import { EventEmitter } from "node:events";

export interface CursorEvent {
  /** move: glide to (x,y). click/type: act at (x,y). navigate: URL bar. scroll. */
  action: "move" | "click" | "type" | "navigate" | "scroll";
  /** CSS px in the page viewport (present for move/click/type). */
  x?: number;
  y?: number;
  /** Short human caption of what the agent is doing right now. */
  label?: string;
  /** For type: the text being entered (so the client can show it). */
  text?: string;
  /** For navigate: the destination URL. */
  url?: string;
  /** For scroll: "up" | "down". */
  direction?: string;
}

// One emitter for the whole process; events are namespaced by sessionId so a
// viewer only ever hears its own session.
const bus = new EventEmitter();
bus.setMaxListeners(0); // one listener per live viewer; do not warn

export function emitCursor(sessionId: string, event: CursorEvent): void {
  bus.emit(sessionId, event);
}

/** Subscribe a live viewer to a session's cursor stream. Returns unsubscribe. */
export function onCursor(sessionId: string, listener: (event: CursorEvent) => void): () => void {
  bus.on(sessionId, listener);
  return () => bus.off(sessionId, listener);
}
