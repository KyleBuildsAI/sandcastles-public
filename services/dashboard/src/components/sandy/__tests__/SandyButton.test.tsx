/**
 * SandyButton - React component coverage.
 *
 * SandyButton is the top-bar shortcut to the real-time voice (Sandy) surface.
 * Since the voice/text separation, the Sandy session lives on its own /voice
 * route (pages/Voice.tsx) instead of a locally-owned overlay, so the button is
 * now stateless: it just navigates. It renders one of two shapes:
 *
 *   - SANDY_ENABLED === false → returns null (ships dark; nothing in the DOM).
 *   - SANDY_ENABLED === true  → a Sparkles button. Clicking it calls
 *                               useNavigate()("/voice") to open the voice page.
 *
 * The two module dependencies are the only seams:
 *   - `./sandyFlag` exports `SANDY_ENABLED`, computed once at module load from
 *     import.meta.env.VITE_SANDY_ENABLED. We control it per-test by re-mocking
 *     the module value and re-importing SandyButton against the fresh registry
 *     (vi.resetModules + vi.doMock + dynamic import).
 *   - `react-router-dom`'s `useNavigate` - replaced with a spy so we can assert
 *     the button routes to /voice without standing up a Router.
 *
 * Covered branches:
 *   - flag off  → renders nothing (container empty, no button), never navigates.
 *   - flag on   → renders the entry button with its a11y attributes/icon.
 *   - click     → navigates to /voice (once per click, no overlay mounted).
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts). Extensionless
 * imports match the project convention.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import type { ComponentType } from "react"

// Shared navigate spy. Declared at module scope so the registry-scoped
// vi.doMock factory inside loadButton can close over it, and the tests can
// assert against it. Reset in beforeEach.
let navigateSpy: ReturnType<typeof vi.fn>

// ── Helper: load SandyButton with SANDY_ENABLED pinned to `enabled` ──────────
// SANDY_ENABLED is read at the top of SandyButton's module, so we re-mock the
// flag module and re-import the component against a fresh module registry for
// each scenario. react-router-dom's useNavigate is mocked the same way so the
// navigate spy is wired into the freshly imported component.
async function loadButton(enabled: boolean): Promise<ComponentType> {
  vi.resetModules()
  vi.doMock("../sandyFlag", () => ({ SANDY_ENABLED: enabled }))
  vi.doMock("react-router-dom", () => ({ useNavigate: () => navigateSpy }))
  const mod = await import("../SandyButton")
  return mod.default as ComponentType
}

beforeEach(() => {
  navigateSpy = vi.fn()
  vi.resetModules()
})

afterEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
})

// ── Flag off - ships dark ────────────────────────────────────────────────────

describe("SandyButton - feature flag off", () => {
  it("renders nothing when SANDY_ENABLED is false", async () => {
    const SandyButton = await loadButton(false)
    const { container } = render(<SandyButton />)

    // Early `return null` → no DOM at all (not even the entry button).
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByRole("button", { name: "Open Sandy voice" })).toBeNull()
  })

  it("never navigates while the flag is off", async () => {
    const SandyButton = await loadButton(false)
    render(<SandyButton />)
    expect(navigateSpy).not.toHaveBeenCalled()
  })
})

// ── Flag on - the entry button ───────────────────────────────────────────────

describe("SandyButton - feature flag on", () => {
  it("renders the entry button with its accessible name, title, and type", async () => {
    const SandyButton = await loadButton(true)
    render(<SandyButton />)

    const btn = screen.getByRole("button", { name: "Open Sandy voice" })
    expect(btn).toBeInTheDocument()
    expect(btn).toHaveAttribute("title", "Sandy voice")
    expect(btn).toHaveAttribute("type", "button")
  })

  it("renders the Sparkles icon inside the button", async () => {
    const SandyButton = await loadButton(true)
    const { container } = render(<SandyButton />)

    const btn = screen.getByRole("button", { name: "Open Sandy voice" })
    // lucide-react renders an <svg>; assert the icon is the button's child.
    const svg = btn.querySelector("svg")
    expect(svg).not.toBeNull()
    expect(container.querySelector("svg")).toBe(svg)
  })

  it("does not navigate before any interaction", async () => {
    const SandyButton = await loadButton(true)
    render(<SandyButton />)

    expect(navigateSpy).not.toHaveBeenCalled()
  })
})

// ── Navigation ───────────────────────────────────────────────────────────────

describe("SandyButton - routes to the voice surface", () => {
  it("navigates to /voice when the button is clicked", async () => {
    const user = userEvent.setup()
    const SandyButton = await loadButton(true)
    render(<SandyButton />)

    await user.click(screen.getByRole("button", { name: "Open Sandy voice" }))

    expect(navigateSpy).toHaveBeenCalledTimes(1)
    expect(navigateSpy).toHaveBeenCalledWith("/voice")
  })

  it("navigates to /voice on each click (no overlay state to toggle)", async () => {
    const user = userEvent.setup()
    const SandyButton = await loadButton(true)
    render(<SandyButton />)

    const btn = screen.getByRole("button", { name: "Open Sandy voice" })
    await user.click(btn)
    await user.click(btn)

    expect(navigateSpy).toHaveBeenCalledTimes(2)
    expect(navigateSpy).toHaveBeenNthCalledWith(1, "/voice")
    expect(navigateSpy).toHaveBeenNthCalledWith(2, "/voice")
    // The entry button remains so the operator can navigate again.
    expect(btn).toBeInTheDocument()
  })
})
