/**
 * Coverage for ResizeHandle - the vertical drag strip on the LEFT edge of the
 * Canvas side panel.
 *
 * ResizeHandle is a pure presentational COMPONENT (named export). It owns no
 * width state: it emits candidate widths via `onResize` while a pointer drag is
 * in progress and a final width via `onCommit` on pointerup / pointercancel /
 * lostpointercapture, plus a sentinel `-1` on double-click (reset). There is no
 * react-router, no react-query, and no api/fetch - every input is a prop - so
 * no providers and no module mocks are needed.
 *
 * Browser-API surface that jsdom does NOT ship and we must stub:
 *   - Element.setPointerCapture / releasePointerCapture (no-op / throwing),
 *   - PointerEvent itself is not constructible in jsdom, so we drive the
 *     handlers with fireEvent.pointer* which dispatches a plain Event carrying
 *     the `button` / `clientX` / `pointerId` fields the component reads.
 *
 * The handle reads `window.innerWidth - clientX` to derive the width, so each
 * test pins window.innerWidth deterministically.
 *
 * Branches covered:
 *   - pointerdown primary button → starts drag, sets pointer capture + body
 *     cursor/userSelect styles, seeds lastWidth,
 *   - pointerdown non-primary button (button !== 0) → ignored, no drag,
 *   - pointermove while dragging → emits onResize(window.innerWidth - clientX),
 *   - pointermove while NOT dragging → no-op,
 *   - pointerup → commits lastWidth, clears body styles, releases capture,
 *   - releasePointerCapture throwing → swallowed (catch branch),
 *   - pointerup while not dragging → no-op (finish early return),
 *   - pointercancel → same finish path as pointerup,
 *   - lostpointercapture while dragging → cleanup + commit,
 *   - lostpointercapture while not dragging → no-op early return,
 *   - double-click → onCommit(-1),
 *   - rendered separator a11y attributes + static structure.
 *
 * The test lives in src/chat/canvas/__tests__/, so the component is
 * "../ResizeHandle".
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, fireEvent, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { ResizeHandle } from "../ResizeHandle"

// ── Helpers ────────────────────────────────────────────────────────────────

/** The component renders a single role="separator" div; grab it. */
function getHandle(): HTMLElement {
  return screen.getByRole("separator", { name: "Resize Canvas panel" })
}

/**
 * Install spies for the pointer-capture API that jsdom omits. By default
 * setPointerCapture / releasePointerCapture do not exist on Element.prototype,
 * so fireEvent would throw when the component calls them. We patch the
 * prototype and return the spies plus a restore fn.
 */
function installPointerCapture(opts: { releaseThrows?: boolean } = {}) {
  const set = vi.fn()
  const release = opts.releaseThrows
    ? vi.fn(() => {
        throw new Error("no active capture for this pointer")
      })
    : vi.fn()

  const proto = Element.prototype as unknown as {
    setPointerCapture?: (id: number) => void
    releasePointerCapture?: (id: number) => void
  }
  const prevSet = proto.setPointerCapture
  const prevRelease = proto.releasePointerCapture
  proto.setPointerCapture = set
  proto.releasePointerCapture = release

  const restore = () => {
    proto.setPointerCapture = prevSet
    proto.releasePointerCapture = prevRelease
  }
  return { set, release, restore }
}

/** Pin window.innerWidth so `innerWidth - clientX` is deterministic. */
function setInnerWidth(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  })
}

let captureRestore: (() => void) | null = null
const originalInnerWidth = window.innerWidth

beforeEach(() => {
  setInnerWidth(1000)
})

afterEach(() => {
  vi.restoreAllMocks()
  captureRestore?.()
  captureRestore = null
  // Reset any body styles the component may have left behind.
  document.body.style.removeProperty("cursor")
  document.body.style.removeProperty("user-select")
  setInnerWidth(originalInnerWidth)
})

// ── Render / a11y structure ──────────────────────────────────────────────────

describe("ResizeHandle - structure", () => {
  it("renders a vertical separator with the resize a11y contract", () => {
    render(<ResizeHandle onResize={vi.fn()} onCommit={vi.fn()} />)
    const handle = getHandle()
    expect(handle).toBeInTheDocument()
    expect(handle).toHaveAttribute("aria-orientation", "vertical")
    expect(handle).toHaveAttribute("title", "Drag to resize · double-click to reset")
    // touch-action:none keeps the browser from hijacking the pointer drag.
    expect(handle).toHaveStyle({ touchAction: "none" })
    // The visible 1px line + the wider hover hit-target are present as children.
    expect(handle.querySelectorAll("div").length).toBe(2)
  })
})

// ── pointerdown gate ─────────────────────────────────────────────────────────

describe("ResizeHandle - pointerdown", () => {
  it("starts a drag on primary button: captures pointer, seeds width, sets body cursor", () => {
    const { set, restore } = installPointerCapture()
    captureRestore = restore
    const onResize = vi.fn()
    const onCommit = vi.fn()
    render(<ResizeHandle onResize={onResize} onCommit={onCommit} />)
    const handle = getHandle()

    fireEvent.pointerDown(handle, { button: 0, clientX: 600, pointerId: 7 })

    // Pointer was captured to this element.
    expect(set).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledWith(7)
    // Body got the drag cursor + selection lock.
    expect(document.body.style.cursor).toBe("ew-resize")
    expect(document.body.style.userSelect).toBe("none")
    // pointerdown alone emits nothing through onResize/onCommit.
    expect(onResize).not.toHaveBeenCalled()
    expect(onCommit).not.toHaveBeenCalled()
  })

  it("ignores non-primary buttons (button !== 0): no drag, no capture, no body styles", () => {
    const { set, restore } = installPointerCapture()
    captureRestore = restore
    const onResize = vi.fn()
    const onCommit = vi.fn()
    render(<ResizeHandle onResize={onResize} onCommit={onCommit} />)
    const handle = getHandle()

    fireEvent.pointerDown(handle, { button: 2, clientX: 600, pointerId: 1 })

    expect(set).not.toHaveBeenCalled()
    expect(document.body.style.cursor).toBe("")
    // A subsequent move must do nothing because dragging never began.
    fireEvent.pointerMove(handle, { clientX: 400 })
    expect(onResize).not.toHaveBeenCalled()
    // pointerup with no active drag is also a no-op.
    fireEvent.pointerUp(handle, { pointerId: 1 })
    expect(onCommit).not.toHaveBeenCalled()
  })
})

// ── pointermove ──────────────────────────────────────────────────────────────

describe("ResizeHandle - pointermove", () => {
  it("emits onResize with (innerWidth - clientX) for each move while dragging", () => {
    const { restore } = installPointerCapture()
    captureRestore = restore
    const onResize = vi.fn()
    render(<ResizeHandle onResize={onResize} onCommit={vi.fn()} />)
    const handle = getHandle()

    setInnerWidth(1000)
    fireEvent.pointerDown(handle, { button: 0, clientX: 600, pointerId: 3 })

    fireEvent.pointerMove(handle, { clientX: 600 }) // 1000 - 600 = 400
    fireEvent.pointerMove(handle, { clientX: 550 }) // 1000 - 550 = 450
    fireEvent.pointerMove(handle, { clientX: 700 }) // 1000 - 700 = 300

    expect(onResize.mock.calls.map((c) => c[0])).toEqual([400, 450, 300])
  })

  it("does nothing on pointermove when no drag is active", () => {
    const onResize = vi.fn()
    render(<ResizeHandle onResize={onResize} onCommit={vi.fn()} />)
    fireEvent.pointerMove(getHandle(), { clientX: 100 })
    expect(onResize).not.toHaveBeenCalled()
  })
})

// ── pointerup / commit ───────────────────────────────────────────────────────

describe("ResizeHandle - pointerup commit", () => {
  it("commits the last requested width, releases capture, and clears body styles", () => {
    const { release, restore } = installPointerCapture()
    captureRestore = restore
    const onResize = vi.fn()
    const onCommit = vi.fn()
    render(<ResizeHandle onResize={onResize} onCommit={onCommit} />)
    const handle = getHandle()

    setInnerWidth(1200)
    fireEvent.pointerDown(handle, { button: 0, clientX: 800, pointerId: 9 })
    fireEvent.pointerMove(handle, { clientX: 700 }) // last width = 1200 - 700 = 500
    fireEvent.pointerUp(handle, { pointerId: 9 })

    expect(onResize).toHaveBeenLastCalledWith(500)
    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit).toHaveBeenCalledWith(500)
    expect(release).toHaveBeenCalledWith(9)
    // Body styles are removed (empty string after removeProperty).
    expect(document.body.style.cursor).toBe("")
    expect(document.body.style.getPropertyValue("user-select")).toBe("")
  })

  it("commits the seeded pointerdown width when released without any move", () => {
    const { restore } = installPointerCapture()
    captureRestore = restore
    const onCommit = vi.fn()
    render(<ResizeHandle onResize={vi.fn()} onCommit={onCommit} />)
    const handle = getHandle()

    setInnerWidth(900)
    fireEvent.pointerDown(handle, { button: 0, clientX: 600, pointerId: 4 }) // seed = 300
    fireEvent.pointerUp(handle, { pointerId: 4 })

    expect(onCommit).toHaveBeenCalledWith(300)
  })

  it("swallows a throwing releasePointerCapture and still commits + cleans up", () => {
    const { release, restore } = installPointerCapture({ releaseThrows: true })
    captureRestore = restore
    const onCommit = vi.fn()
    render(<ResizeHandle onResize={vi.fn()} onCommit={onCommit} />)
    const handle = getHandle()

    setInnerWidth(1000)
    fireEvent.pointerDown(handle, { button: 0, clientX: 500, pointerId: 2 }) // seed = 500
    fireEvent.pointerUp(handle, { pointerId: 2 })

    expect(release).toHaveBeenCalled()
    // The throw is caught; commit + cleanup still happen.
    expect(onCommit).toHaveBeenCalledWith(500)
    expect(document.body.style.cursor).toBe("")
  })

  it("does nothing on pointerup when no drag was started", () => {
    const { release, restore } = installPointerCapture()
    captureRestore = restore
    const onCommit = vi.fn()
    render(<ResizeHandle onResize={vi.fn()} onCommit={onCommit} />)

    fireEvent.pointerUp(getHandle(), { pointerId: 1 })

    expect(onCommit).not.toHaveBeenCalled()
    expect(release).not.toHaveBeenCalled()
  })
})

// ── pointercancel ────────────────────────────────────────────────────────────

describe("ResizeHandle - pointercancel", () => {
  it("treats pointercancel exactly like pointerup (commit + cleanup)", () => {
    const { release, restore } = installPointerCapture()
    captureRestore = restore
    const onCommit = vi.fn()
    render(<ResizeHandle onResize={vi.fn()} onCommit={onCommit} />)
    const handle = getHandle()

    setInnerWidth(1000)
    fireEvent.pointerDown(handle, { button: 0, clientX: 350, pointerId: 5 }) // seed = 650
    fireEvent.pointerMove(handle, { clientX: 400 }) // last = 600
    fireEvent.pointerCancel(handle, { pointerId: 5 })

    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit).toHaveBeenCalledWith(600)
    expect(release).toHaveBeenCalledWith(5)
    expect(document.body.style.cursor).toBe("")
  })
})

// ── lostpointercapture fallback ──────────────────────────────────────────────

describe("ResizeHandle - lostpointercapture", () => {
  it("commits + cleans up when capture is lost mid-drag", () => {
    const { restore } = installPointerCapture()
    captureRestore = restore
    const onCommit = vi.fn()
    render(<ResizeHandle onResize={vi.fn()} onCommit={onCommit} />)
    const handle = getHandle()

    setInnerWidth(1000)
    fireEvent.pointerDown(handle, { button: 0, clientX: 250, pointerId: 6 }) // seed = 750
    fireEvent.pointerMove(handle, { clientX: 300 }) // last = 700

    // React listens for onLostPointerCapture; dispatch the DOM event.
    act(() => {
      fireEvent(handle, new Event("lostpointercapture", { bubbles: true }))
    })

    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit).toHaveBeenCalledWith(700)
    expect(document.body.style.cursor).toBe("")
  })

  it("is a no-op when lostpointercapture fires without an active drag", () => {
    const onCommit = vi.fn()
    render(<ResizeHandle onResize={vi.fn()} onCommit={onCommit} />)
    const handle = getHandle()

    act(() => {
      fireEvent(handle, new Event("lostpointercapture", { bubbles: true }))
    })

    expect(onCommit).not.toHaveBeenCalled()
  })

  it("does not double-commit when pointerup already ended the drag before capture loss", () => {
    const { restore } = installPointerCapture()
    captureRestore = restore
    const onCommit = vi.fn()
    render(<ResizeHandle onResize={vi.fn()} onCommit={onCommit} />)
    const handle = getHandle()

    setInnerWidth(1000)
    fireEvent.pointerDown(handle, { button: 0, clientX: 400, pointerId: 8 })
    fireEvent.pointerUp(handle, { pointerId: 8 }) // dragging -> false, commit once

    act(() => {
      fireEvent(handle, new Event("lostpointercapture", { bubbles: true }))
    })

    // The lostpointercapture early-returns because dragging is already false.
    expect(onCommit).toHaveBeenCalledTimes(1)
  })
})

// ── double-click reset ───────────────────────────────────────────────────────

describe("ResizeHandle - double-click reset", () => {
  it("commits the reset sentinel (-1) on double-click", async () => {
    const onCommit = vi.fn()
    render(<ResizeHandle onResize={vi.fn()} onCommit={onCommit} />)
    const handle = getHandle()

    await act(async () => {
      fireEvent.doubleClick(handle)
    })

    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit).toHaveBeenCalledWith(-1)
  })

  it("reset via double-click also works through userEvent dblClick", async () => {
    // userEvent.dblClick synthesizes real pointer/mouse events, so the
    // component's onPointerDown runs and calls setPointerCapture - which jsdom
    // omits. Install the capture stub for this gesture too.
    const { restore } = installPointerCapture()
    captureRestore = restore
    const user = userEvent.setup()
    const onCommit = vi.fn()
    render(<ResizeHandle onResize={vi.fn()} onCommit={onCommit} />)

    await user.dblClick(getHandle())

    // The double-click handler fires onCommit(-1); pointerdown/up during the
    // gesture may also commit a width, so assert the reset sentinel landed.
    expect(onCommit).toHaveBeenCalledWith(-1)
  })
})

// ── full gesture integration ─────────────────────────────────────────────────

describe("ResizeHandle - full drag gesture", () => {
  it("down → multiple moves → up emits the streaming widths then the final commit", () => {
    const { set, release, restore } = installPointerCapture()
    captureRestore = restore
    const onResize = vi.fn()
    const onCommit = vi.fn()
    render(<ResizeHandle onResize={onResize} onCommit={onCommit} />)
    const handle = getHandle()

    setInnerWidth(1000)
    fireEvent.pointerDown(handle, { button: 0, clientX: 600, pointerId: 11 })
    fireEvent.pointerMove(handle, { clientX: 580 }) // 420
    fireEvent.pointerMove(handle, { clientX: 560 }) // 440
    fireEvent.pointerMove(handle, { clientX: 540 }) // 460
    fireEvent.pointerUp(handle, { pointerId: 11 })

    expect(set).toHaveBeenCalledWith(11)
    expect(release).toHaveBeenCalledWith(11)
    expect(onResize.mock.calls.map((c) => c[0])).toEqual([420, 440, 460])
    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit).toHaveBeenCalledWith(460) // last streamed width
  })
})
