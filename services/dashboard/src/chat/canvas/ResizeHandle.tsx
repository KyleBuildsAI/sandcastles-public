/**
 * ResizeHandle - vertical drag strip on the LEFT edge of the Canvas
 * side panel.
 *
 * Implementation note: we use Pointer Events + setPointerCapture
 * instead of MouseDown→document.mousemove. The pointer-capture API
 * routes every subsequent move/up to *this* element until release -
 * even when the cursor is over an iframe, contentEditable, textarea,
 * or another component that would otherwise swallow the events. The
 * earlier mouseup-on-document approach silently lost events when the
 * user dragged across the editor body, which made the handle feel
 * "glowing but stuck."
 *
 * Width is owned by the parent. We just emit candidate widths via
 * onResize while dragging; the parent clamps + persists.
 */
import { useCallback, useRef } from "react"

export function ResizeHandle({ onResize, onCommit }: {
  /** Called continuously while dragging with the new requested width. */
  onResize: (width: number) => void
  /** Called once on pointerup with the final width (or -1 to reset). */
  onCommit: (width: number) => void
}) {
  const dragging = useRef(false)
  const lastWidth = useRef(0)

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    // Only accept primary button presses; ignore right/middle clicks.
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    dragging.current = true
    lastWidth.current = window.innerWidth - e.clientX
    e.currentTarget.setPointerCapture(e.pointerId)
    document.body.style.cursor = "ew-resize"
    document.body.style.userSelect = "none"
  }, [])

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return
    const w = window.innerWidth - e.clientX
    lastWidth.current = w
    onResize(w)
  }, [onResize])

  const finish = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragging.current) return
    dragging.current = false
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* */ }
    document.body.style.removeProperty("cursor")
    document.body.style.removeProperty("user-select")
    onCommit(lastWidth.current)
  }, [onCommit])

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize Canvas panel"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={finish}
      onPointerCancel={finish}
      onLostPointerCapture={() => {
        // Last-resort cleanup; same effect as a pointerup we missed.
        if (!dragging.current) return
        dragging.current = false
        document.body.style.removeProperty("cursor")
        document.body.style.removeProperty("user-select")
        onCommit(lastWidth.current)
      }}
      onDoubleClick={() => onCommit(-1)}
      title="Drag to resize · double-click to reset"
      // Wider hit-target (10px) sitting half on either side of the
      // panel border. The visible 1px line stays centered at left:0.
      style={{ touchAction: "none" }}
      className="absolute -left-[5px] top-0 bottom-0 w-[10px] cursor-ew-resize z-30 group select-none"
    >
      <div className="absolute inset-y-0 left-[5px] w-px bg-sc-border group-hover:bg-sc-accent transition-colors" />
      <div className="absolute inset-y-0 left-[3px] w-1 bg-transparent group-hover:bg-sc-accent/20 rounded-full transition-colors" />
    </div>
  )
}
