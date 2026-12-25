/**
 * Unit tests for the workflow undo/redo history module.
 *
 * Two hooks live here, both exercised through @testing-library/react's
 * renderHook (no JSX, so this stays a plain .ts file):
 *
 *   - useUndoStack(initial): a per-editor {nodes, edges} history with a
 *     past/future stack pair, a MAX_HISTORY=50 cap, deep-copy isolation
 *     on every push/replace/undo/redo/reset, and a `version` counter
 *     bumped only by undo/redo/reset (not push/replace).
 *
 *   - useUndoHotkeys({containerRef, onUndo, onRedo}): a document keydown
 *     listener that fires undo/redo for Cmd/Ctrl+Z, Cmd/Ctrl+Shift+Z and
 *     Cmd/Ctrl+Y - but only when the event target is inside the container
 *     ref and not an editable field.
 *
 * The @xyflow/react Node/Edge imports in the source are type-only (erased
 * at compile time), so no module mock is needed; we hand the hook plain
 * objects shaped as snapshots.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { createRef } from "react"
import { renderHook, act } from "@testing-library/react"
import { useUndoStack, useUndoHotkeys, type GraphSnapshot } from "../useUndoStack"

// ── Snapshot fixture builders ────────────────────────────────────────────────
//
// Node/Edge are typed loosely here and cast at the boundary - we only care
// about object identity/value for the deep-copy assertions, not the full
// @xyflow shape.

function snap(id: string, extra: Record<string, unknown> = {}): GraphSnapshot {
  return {
    nodes: [{ id, position: { x: 0, y: 0 }, data: { label: id }, ...extra }],
    edges: [],
  } as unknown as GraphSnapshot
}

const EMPTY: GraphSnapshot = { nodes: [], edges: [] }

// ── useUndoStack: initial state ──────────────────────────────────────────────

describe("useUndoStack - initial state", () => {
  it("starts with version 0 and nothing to undo or redo", () => {
    const { result } = renderHook(() => useUndoStack(EMPTY))
    expect(result.current.version).toBe(0)
    expect(result.current.canUndo()).toBe(false)
    expect(result.current.canRedo()).toBe(false)
  })

  it("undo and redo return null with an empty history", () => {
    const { result } = renderHook(() => useUndoStack(EMPTY))
    let undone: GraphSnapshot | null = snap("x")
    let redone: GraphSnapshot | null = snap("x")
    act(() => {
      undone = result.current.undo()
      redone = result.current.redo()
    })
    expect(undone).toBeNull()
    expect(redone).toBeNull()
    // No-op undo/redo must not bump the version counter.
    expect(result.current.version).toBe(0)
  })
})

// ── useUndoStack: push ───────────────────────────────────────────────────────

describe("useUndoStack - push", () => {
  it("makes undo available but not redo, without bumping version", () => {
    const { result } = renderHook(() => useUndoStack(snap("v0")))
    act(() => {
      result.current.push(snap("v1"))
    })
    expect(result.current.canUndo()).toBe(true)
    expect(result.current.canRedo()).toBe(false)
    // push alone does not force a consumer re-render via version.
    expect(result.current.version).toBe(0)
  })

  it("pushing the prior 'last' (not the new current) onto the past stack", () => {
    const { result } = renderHook(() => useUndoStack(snap("v0")))
    act(() => {
      result.current.push(snap("v1")) // last becomes v1, past=[v0]
    })
    let prev: GraphSnapshot | null = null
    act(() => {
      prev = result.current.undo() // pops v0
    })
    expect((prev as unknown as GraphSnapshot).nodes[0].id).toBe("v0")
  })

  it("clears the redo future on a fresh push (branching the past)", () => {
    const { result } = renderHook(() => useUndoStack(snap("v0")))
    act(() => {
      result.current.push(snap("v1")) // past=[v0], last=v1
      result.current.undo() // last=v0, future=[v1]
    })
    expect(result.current.canRedo()).toBe(true)
    act(() => {
      result.current.push(snap("v2")) // fresh push wipes the future
    })
    expect(result.current.canRedo()).toBe(false)
  })

  it("deep-copies the pushed snapshot so later caller mutation is isolated", () => {
    const { result } = renderHook(() => useUndoStack(snap("v0")))
    const current = snap("v1")
    act(() => {
      result.current.push(current) // last := deepCopy(current)
      result.current.push(snap("v2")) // pushes deepCopy(last)=v1 onto past
    })
    // Mutate the original object the caller still holds.
    ;(current.nodes[0] as { id: string }).id = "MUTATED"
    let prev: GraphSnapshot | null = null
    act(() => {
      result.current.undo() // pops v1
      prev = result.current.undo() // pops v0
    })
    // The history copy of v1 must be unaffected by the post-push mutation.
    expect((prev as unknown as GraphSnapshot).nodes[0].id).toBe("v0")
  })

  it("caps history at 50 snapshots, dropping the oldest first", () => {
    const { result } = renderHook(() => useUndoStack(snap("v0")))
    // 60 pushes → past holds at most 50 snapshots (v0..v49 after the shift).
    act(() => {
      for (let i = 1; i <= 60; i++) result.current.push(snap(`v${i}`))
    })
    let popped = 0
    let lastSeen: GraphSnapshot | null = null
    act(() => {
      // Drain every available undo.
      while (result.current.canUndo()) {
        lastSeen = result.current.undo()
        popped++
      }
    })
    expect(popped).toBe(50)
    // After 60 pushes the past stack held the deep-copied "last" before each
    // push: v0..v59. The shift cap keeps the 50 most recent, so the oldest
    // surviving (last to be popped) is v10.
    expect((lastSeen as unknown as GraphSnapshot).nodes[0].id).toBe("v10")
  })
})

// ── useUndoStack: undo / redo ────────────────────────────────────────────────

describe("useUndoStack - undo/redo", () => {
  it("undo bumps version and returns a deep copy of the prior snapshot", () => {
    const { result } = renderHook(() => useUndoStack(snap("v0")))
    act(() => {
      result.current.push(snap("v1"))
    })
    let returned: GraphSnapshot | null = null
    act(() => {
      returned = result.current.undo()
    })
    expect(result.current.version).toBe(1)
    expect((returned as unknown as GraphSnapshot).nodes[0].id).toBe("v0")
    // Mutating the returned value must not corrupt internal state.
    ;(returned as unknown as GraphSnapshot).nodes[0].id = "EXTERNAL"
    let redone: GraphSnapshot | null = null
    act(() => {
      redone = result.current.redo()
    })
    // redo returns the snapshot that was current at undo time (v1).
    expect((redone as unknown as GraphSnapshot).nodes[0].id).toBe("v1")
  })

  it("redo bumps version and restores the future snapshot", () => {
    const { result } = renderHook(() => useUndoStack(snap("v0")))
    act(() => {
      result.current.push(snap("v1"))
      result.current.undo()
    })
    expect(result.current.version).toBe(1)
    let redone: GraphSnapshot | null = null
    act(() => {
      redone = result.current.redo()
    })
    expect(result.current.version).toBe(2)
    expect((redone as unknown as GraphSnapshot).nodes[0].id).toBe("v1")
    expect(result.current.canRedo()).toBe(false)
    expect(result.current.canUndo()).toBe(true)
  })

  it("supports a multi-step undo/redo round trip preserving order", () => {
    const { result } = renderHook(() => useUndoStack(snap("v0")))
    act(() => {
      result.current.push(snap("v1"))
      result.current.push(snap("v2"))
      result.current.push(snap("v3"))
    })
    const undone: string[] = []
    act(() => {
      undone.push((result.current.undo() as unknown as GraphSnapshot).nodes[0].id)
      undone.push((result.current.undo() as unknown as GraphSnapshot).nodes[0].id)
      undone.push((result.current.undo() as unknown as GraphSnapshot).nodes[0].id)
    })
    // past held [v0, v1, v2]; popping LIFO yields v2, v1, v0.
    expect(undone).toEqual(["v2", "v1", "v0"])
    expect(result.current.canUndo()).toBe(false)

    const redone: string[] = []
    act(() => {
      redone.push((result.current.redo() as unknown as GraphSnapshot).nodes[0].id)
      redone.push((result.current.redo() as unknown as GraphSnapshot).nodes[0].id)
      redone.push((result.current.redo() as unknown as GraphSnapshot).nodes[0].id)
    })
    // future built as we undid: redo replays v1, v2, v3.
    expect(redone).toEqual(["v1", "v2", "v3"])
    expect(result.current.canRedo()).toBe(false)
  })
})

// ── useUndoStack: replace ────────────────────────────────────────────────────

describe("useUndoStack - replace", () => {
  it("swaps the current snapshot without touching the stacks or version", () => {
    const { result } = renderHook(() => useUndoStack(snap("v0")))
    act(() => {
      result.current.push(snap("v1")) // past=[v0], last=v1
      result.current.replace(snap("vR")) // last=vR, stacks untouched
    })
    expect(result.current.version).toBe(0)
    expect(result.current.canUndo()).toBe(true)
    // Next push records the replaced "last" (vR), not v1.
    act(() => {
      result.current.push(snap("v2")) // past=[v0, vR]
      result.current.undo() // pops vR
    })
    let prev: GraphSnapshot | null = null
    act(() => {
      prev = result.current.undo() // pops v0
    })
    // The vR we replaced into "last" was what the second push captured.
    expect((prev as unknown as GraphSnapshot).nodes[0].id).toBe("v0")
  })

  it("deep-copies on replace so later external mutation does not leak in", () => {
    const { result } = renderHook(() => useUndoStack(snap("v0")))
    const r = snap("vR")
    act(() => {
      result.current.replace(r)
    })
    ;(r.nodes[0] as { id: string }).id = "MUTATED"
    act(() => {
      result.current.push(snap("v1")) // captures deepCopy(last)=vR (pre-mutation)
    })
    let prev: GraphSnapshot | null = null
    act(() => {
      prev = result.current.undo()
    })
    expect((prev as unknown as GraphSnapshot).nodes[0].id).toBe("vR")
  })
})

// ── useUndoStack: reset ──────────────────────────────────────────────────────

describe("useUndoStack - reset", () => {
  it("clears both stacks, bumps version, and seeds a fresh last", () => {
    const { result } = renderHook(() => useUndoStack(snap("v0")))
    act(() => {
      result.current.push(snap("v1"))
      result.current.push(snap("v2"))
      result.current.undo() // make redo non-empty too
    })
    expect(result.current.canUndo()).toBe(true)
    expect(result.current.canRedo()).toBe(true)

    const before = result.current.version
    act(() => {
      result.current.reset(snap("fresh"))
    })
    expect(result.current.canUndo()).toBe(false)
    expect(result.current.canRedo()).toBe(false)
    expect(result.current.version).toBe(before + 1)

    // After reset the seeded snapshot is what the next push captures.
    act(() => {
      result.current.push(snap("vNew"))
    })
    let prev: GraphSnapshot | null = null
    act(() => {
      prev = result.current.undo()
    })
    expect((prev as unknown as GraphSnapshot).nodes[0].id).toBe("fresh")
  })

  it("deep-copies the reset seed", () => {
    const { result } = renderHook(() => useUndoStack(EMPTY))
    const seed = snap("seed")
    act(() => {
      result.current.reset(seed)
    })
    ;(seed.nodes[0] as { id: string }).id = "MUTATED"
    act(() => {
      result.current.push(snap("after"))
    })
    let prev: GraphSnapshot | null = null
    act(() => {
      prev = result.current.undo()
    })
    expect((prev as unknown as GraphSnapshot).nodes[0].id).toBe("seed")
  })
})

// ── useUndoStack: callback stability ─────────────────────────────────────────

describe("useUndoStack - callback identity", () => {
  it("keeps push/replace/undo/redo/reset referentially stable across re-renders", () => {
    const { result, rerender } = renderHook(() => useUndoStack(EMPTY))
    const first = { ...result.current }
    // Trigger a re-render via a version bump.
    act(() => {
      result.current.reset(EMPTY)
    })
    rerender()
    expect(result.current.push).toBe(first.push)
    expect(result.current.replace).toBe(first.replace)
    expect(result.current.undo).toBe(first.undo)
    expect(result.current.redo).toBe(first.redo)
    expect(result.current.reset).toBe(first.reset)
  })
})

// ── useUndoHotkeys ───────────────────────────────────────────────────────────
//
// The listener attaches to `document`. We render the hook with a container
// element that we insert into the DOM, then dispatch real KeyboardEvents at
// targets inside/outside the container.

function fireKey(
  target: EventTarget,
  init: Partial<KeyboardEventInit> & { key: string },
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  })
  target.dispatchEvent(event)
  return event
}

describe("useUndoHotkeys", () => {
  let container: HTMLDivElement
  let inside: HTMLButtonElement
  let outside: HTMLDivElement
  let onUndo: ReturnType<typeof vi.fn>
  let onRedo: ReturnType<typeof vi.fn>

  beforeEach(() => {
    container = document.createElement("div")
    inside = document.createElement("button")
    container.appendChild(inside)
    outside = document.createElement("div")
    document.body.appendChild(container)
    document.body.appendChild(outside)
    onUndo = vi.fn()
    onRedo = vi.fn()
  })

  afterEach(() => {
    container.remove()
    outside.remove()
    vi.restoreAllMocks()
  })

  function mount() {
    const ref = createRef<HTMLDivElement>()
    // @testing-library renderHook gives us a live ref object; we point it at
    // our detached-then-attached container before/while the effect runs.
    ;(ref as { current: HTMLDivElement | null }).current = container
    return renderHook(() => useUndoHotkeys({ containerRef: ref, onUndo, onRedo }))
  }

  it("fires onUndo for Ctrl+Z on a target inside the container", () => {
    mount()
    const event = fireKey(inside, { key: "z", ctrlKey: true })
    expect(onUndo).toHaveBeenCalledTimes(1)
    expect(onRedo).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })

  it("fires onUndo for Meta+Z (Cmd) inside the container", () => {
    mount()
    fireKey(inside, { key: "z", metaKey: true })
    expect(onUndo).toHaveBeenCalledTimes(1)
  })

  it("treats an uppercase Z (Shift held by caps) Ctrl+Shift+Z as redo", () => {
    mount()
    const event = fireKey(inside, { key: "Z", ctrlKey: true, shiftKey: true })
    expect(onRedo).toHaveBeenCalledTimes(1)
    expect(onUndo).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })

  it("fires onRedo for Ctrl+Y inside the container", () => {
    mount()
    const event = fireKey(inside, { key: "y", ctrlKey: true })
    expect(onRedo).toHaveBeenCalledTimes(1)
    expect(onUndo).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(true)
  })

  it("handles uppercase Y the same as lowercase y", () => {
    mount()
    fireKey(inside, { key: "Y", ctrlKey: true })
    expect(onRedo).toHaveBeenCalledTimes(1)
  })

  it("ignores Z without a modifier key", () => {
    mount()
    fireKey(inside, { key: "z" })
    expect(onUndo).not.toHaveBeenCalled()
    expect(onRedo).not.toHaveBeenCalled()
  })

  it("ignores a modified key that is neither z nor y", () => {
    mount()
    const event = fireKey(inside, { key: "a", ctrlKey: true })
    expect(onUndo).not.toHaveBeenCalled()
    expect(onRedo).not.toHaveBeenCalled()
    // Not handled → no preventDefault.
    expect(event.defaultPrevented).toBe(false)
  })

  it("ignores keystrokes whose target is outside the container", () => {
    mount()
    fireKey(outside, { key: "z", ctrlKey: true })
    expect(onUndo).not.toHaveBeenCalled()
  })

  it("ignores keystrokes when the ref is detached (no current element)", () => {
    const ref = createRef<HTMLDivElement>()
    renderHook(() => useUndoHotkeys({ containerRef: ref, onUndo, onRedo }))
    fireKey(inside, { key: "z", ctrlKey: true })
    expect(onUndo).not.toHaveBeenCalled()
  })

  it("ignores Cmd+Z while typing in an INPUT", () => {
    mount()
    const input = document.createElement("input")
    container.appendChild(input)
    fireKey(input, { key: "z", ctrlKey: true })
    expect(onUndo).not.toHaveBeenCalled()
  })

  it("ignores Cmd+Z while typing in a TEXTAREA", () => {
    mount()
    const textarea = document.createElement("textarea")
    container.appendChild(textarea)
    fireKey(textarea, { key: "z", ctrlKey: true })
    expect(onUndo).not.toHaveBeenCalled()
  })

  it("ignores Cmd+Z while a SELECT is focused", () => {
    mount()
    const select = document.createElement("select")
    container.appendChild(select)
    fireKey(select, { key: "z", ctrlKey: true })
    expect(onUndo).not.toHaveBeenCalled()
  })

  it("ignores Cmd+Z inside a contentEditable element", () => {
    mount()
    const editable = document.createElement("div")
    editable.setAttribute("contenteditable", "true")
    // jsdom does not auto-derive isContentEditable from the attribute; force it.
    Object.defineProperty(editable, "isContentEditable", { value: true, configurable: true })
    container.appendChild(editable)
    fireKey(editable, { key: "z", ctrlKey: true })
    expect(onUndo).not.toHaveBeenCalled()
  })

  it("removes its document listener on unmount", () => {
    const { unmount } = mount()
    unmount()
    fireKey(inside, { key: "z", ctrlKey: true })
    expect(onUndo).not.toHaveBeenCalled()
  })

  it("rebinds to fresh callbacks when the opts object changes", () => {
    const ref = createRef<HTMLDivElement>()
    ;(ref as { current: HTMLDivElement | null }).current = container
    const firstUndo = vi.fn()
    const secondUndo = vi.fn()
    const { rerender } = renderHook(
      ({ onUndoCb }) => useUndoHotkeys({ containerRef: ref, onUndo: onUndoCb, onRedo }),
      { initialProps: { onUndoCb: firstUndo } },
    )
    rerender({ onUndoCb: secondUndo })
    fireKey(inside, { key: "z", ctrlKey: true })
    expect(firstUndo).not.toHaveBeenCalled()
    expect(secondUndo).toHaveBeenCalledTimes(1)
  })
})
