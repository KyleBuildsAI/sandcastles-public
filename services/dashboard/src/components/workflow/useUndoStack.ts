/**
 * useUndoStack - tiny per-editor history for {nodes, edges} graphs.
 *
 * Pushes a new snapshot whenever the user commits a structural
 * change (drop a node, connect, delete, move-stop). Redo lives in a
 * sibling stack that gets cleared on every fresh push (standard
 * editor history semantics - branching the past wipes the redo
 * future).
 *
 * Cap at 50 snapshots to keep memory bounded; older snapshots drop
 * off the bottom. Mirrors the pattern Draw.tsx already uses for its
 * stroke history.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import type { Node, Edge } from "@xyflow/react"

export interface GraphSnapshot { nodes: Node[]; edges: Edge[] }

const MAX_HISTORY = 50

export function useUndoStack(initial: GraphSnapshot) {
  const past = useRef<GraphSnapshot[]>([])
  const future = useRef<GraphSnapshot[]>([])
  const [version, setVersion] = useState(0) // bumped to force consumer re-renders when undo/redo lands
  const last = useRef<GraphSnapshot>(initial)

  // Capture a snapshot. Caller passes the CURRENT graph; we deep-copy
  // and push onto the past stack, drop the redo future, cap to MAX.
  const push = useCallback((current: GraphSnapshot) => {
    past.current.push(deepCopy(last.current))
    if (past.current.length > MAX_HISTORY) past.current.shift()
    future.current = []
    last.current = deepCopy(current)
  }, [])

  // Replace the current "last" without pushing - used after undo/redo.
  const replace = useCallback((g: GraphSnapshot) => { last.current = deepCopy(g) }, [])

  const undo = useCallback((): GraphSnapshot | null => {
    if (past.current.length === 0) return null
    const prev = past.current.pop()!
    future.current.push(deepCopy(last.current))
    last.current = prev
    setVersion((v) => v + 1)
    return deepCopy(prev)
  }, [])

  const redo = useCallback((): GraphSnapshot | null => {
    if (future.current.length === 0) return null
    const next = future.current.pop()!
    past.current.push(deepCopy(last.current))
    last.current = next
    setVersion((v) => v + 1)
    return deepCopy(next)
  }, [])

  const reset = useCallback((g: GraphSnapshot) => {
    past.current = []; future.current = []
    last.current = deepCopy(g)
    setVersion((v) => v + 1)
  }, [])

  return {
    push, replace, undo, redo, reset, version,
    canUndo: () => past.current.length > 0,
    canRedo: () => future.current.length > 0,
  }
}

/** Use registerKeyboard with the editor's ref so Cmd/Ctrl+Z and
 *  Cmd/Ctrl+Shift+Z trigger undo/redo *only* when the canvas has
 *  focus. We don't want global hotkeys colliding with a textarea. */
export function useUndoHotkeys(opts: {
  containerRef: React.RefObject<HTMLElement | null>
  onUndo: () => void
  onRedo: () => void
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return
      const target = e.target as HTMLElement | null
      // Don't grab Cmd/Z when the user is typing in an input.
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return
      if (target && target.isContentEditable) return
      const inside = opts.containerRef.current?.contains(target) ?? false
      if (!inside) return
      if (e.key === "z" || e.key === "Z") {
        e.preventDefault()
        if (e.shiftKey) opts.onRedo()
        else opts.onUndo()
      } else if (e.key === "y" || e.key === "Y") {
        e.preventDefault()
        opts.onRedo()
      }
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [opts])
}

function deepCopy<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T
}
