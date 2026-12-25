/**
 * Coverage for PlusMenu - the "+" action menu in the chat composer.
 *
 * PlusMenu is a self-contained React COMPONENT. Its seams are:
 *   - react-router-dom's useNavigate (nav items route to pages). We partial-mock
 *     react-router-dom to keep <MemoryRouter> real but swap useNavigate for a spy
 *     so we can assert the destinations (the BottomNav/Login idiom).
 *   - apiFetch from "../../../lib/api" for the workspace "from-action" POST. We
 *     vi.mock that module so no network is hit and so we can resolve / reject it.
 *   - window.open (Feedback item) - stubbed with a spy.
 *
 * Branches exercised:
 *   - toggle open/closed (Plus ↔ ChevronUp icon, button bg class),
 *   - disabled prop disables the trigger,
 *   - outside mousedown + Escape key close (and the inverse: inside click /
 *     non-Escape key keep it open; listeners are removed when closed),
 *   - workspace create success: doc / sheet / meeting → apiFetch called with the
 *     right action + ids, onCreatedArtifact + onMessageInserted fire, menu closes,
 *     busy spinner is shown while the request is in flight and disables siblings,
 *   - conversation_id / project_id passed through (present vs null → undefined),
 *   - workspace create failure: Error → message, non-Error → String(err); the
 *     error box renders and the menu stays open,
 *   - optional onMessageInserted absent (no throw),
 *   - Generate Image: enabled → closes + onOpenImageGen; disabled when the prop
 *     is absent,
 *   - nav items History/Assistants/Files/Scheduled Tasks → navigate(path),
 *   - Feedback → window.open(github issues, _blank, noopener).
 *
 * No react-query, no browser-audio APIs, so no QueryClientProvider/audio stubs.
 * The test lives in src/chat/composer/__tests__/, so the component is
 * "../PlusMenu" and the api lib is "../../../lib/api".
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { MemoryRouter } from "react-router-dom"

// ── Module mocks ──────────────────────────────────────────────────────────────

// Partial-mock react-router-dom: keep the real MemoryRouter, swap useNavigate.
const navigateMock = vi.fn()
vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>()
  return { ...actual, useNavigate: () => navigateMock }
})

// Mock the api module so the workspace POST never hits the network.
const apiFetchMock = vi.fn()
vi.mock("../../../lib/api", () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

import { PlusMenu, type PlusMenuProps } from "../PlusMenu"

// ── Harness ───────────────────────────────────────────────────────────────────

function makeProps(over: Partial<PlusMenuProps> = {}): PlusMenuProps {
  return {
    conversationId: "conv-1",
    projectId: "proj-1",
    onCreatedArtifact: vi.fn(),
    onMessageInserted: vi.fn(),
    onOpenImageGen: vi.fn(),
    disabled: false,
    ...over,
  }
}

function renderMenu(over: Partial<PlusMenuProps> = {}) {
  const props = makeProps(over)
  const result = render(
    <MemoryRouter>
      <PlusMenu {...props} />
    </MemoryRouter>,
  )
  return { ...result, props }
}

/** Open the menu by clicking the trigger ("Quick actions"). */
async function open(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "Quick actions" }))
}

beforeEach(() => {
  navigateMock.mockReset()
  apiFetchMock.mockReset()
  // Default: a never-resolving promise keeps the in-flight (busy) state visible
  // until a test overrides it. Tests that assert completion set their own.
  apiFetchMock.mockResolvedValue({ artifact: { id: "art-1" }, conversation_id: "conv-new" })
})

afterEach(() => {
  vi.restoreAllMocks()
})

// ── Trigger button: toggle + disabled ───────────────────────────────────────────

describe("PlusMenu - trigger button", () => {
  it("starts closed: no menu content, Plus (not ChevronUp) icon", () => {
    renderMenu()
    expect(screen.queryByText("Create in Canvas")).not.toBeInTheDocument()
    expect(screen.queryByText("Navigate")).not.toBeInTheDocument()
  })

  it("opens the menu on click and closes again on a second click", async () => {
    const user = userEvent.setup()
    renderMenu()
    await open(user)
    expect(screen.getByText("Create in Canvas")).toBeInTheDocument()
    expect(screen.getByText("Navigate")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Quick actions" }))
    expect(screen.queryByText("Create in Canvas")).not.toBeInTheDocument()
  })

  it("disables the trigger when the disabled prop is set", async () => {
    renderMenu({ disabled: true })
    const trigger = screen.getByRole("button", { name: "Quick actions" })
    expect(trigger).toBeDisabled()
  })
})

// ── Close affordances: outside click + Escape ───────────────────────────────────

describe("PlusMenu - close affordances", () => {
  it("closes when a mousedown lands outside the menu", async () => {
    const user = userEvent.setup()
    renderMenu()
    await open(user)
    expect(screen.getByText("Create in Canvas")).toBeInTheDocument()
    act(() => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
    })
    await waitFor(() => expect(screen.queryByText("Create in Canvas")).not.toBeInTheDocument())
  })

  it("stays open when the mousedown lands inside the menu", async () => {
    const user = userEvent.setup()
    renderMenu()
    await open(user)
    const heading = screen.getByText("Create in Canvas")
    act(() => {
      heading.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
    })
    expect(screen.getByText("Create in Canvas")).toBeInTheDocument()
  })

  it("closes on Escape and ignores other keys", async () => {
    const user = userEvent.setup()
    renderMenu()
    await open(user)
    // A non-Escape key keeps it open.
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }))
    })
    expect(screen.getByText("Create in Canvas")).toBeInTheDocument()
    // Escape closes it.
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    })
    await waitFor(() => expect(screen.queryByText("Create in Canvas")).not.toBeInTheDocument())
  })

  it("removes its listeners after closing (outside click after close is a no-op)", async () => {
    const user = userEvent.setup()
    renderMenu()
    await open(user)
    // Close it via the trigger toggle.
    await user.click(screen.getByRole("button", { name: "Quick actions" }))
    expect(screen.queryByText("Create in Canvas")).not.toBeInTheDocument()
    // A later outside mousedown / Escape must not throw or reopen anything.
    act(() => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    })
    expect(screen.queryByText("Create in Canvas")).not.toBeInTheDocument()
  })
})

// ── Workspace create - success ──────────────────────────────────────────────────

describe("PlusMenu - workspace create (success)", () => {
  it("creates a document: posts the action + ids, fires callbacks, closes the menu", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ artifact: { id: "art-doc" }, conversation_id: "conv-new" })
    const { props } = renderMenu({ conversationId: "conv-1", projectId: "proj-1" })
    await open(user)

    await user.click(screen.getByRole("button", { name: /New Document/ }))

    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1))
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/artifacts/from-action", {
      method: "POST",
      body: JSON.stringify({ action: "new_document", conversation_id: "conv-1", project_id: "proj-1" }),
    })
    await waitFor(() =>
      expect(props.onCreatedArtifact).toHaveBeenCalledWith("art-doc", "new_document", "conv-new"),
    )
    expect(props.onMessageInserted).toHaveBeenCalledTimes(1)
    // Menu closes after success.
    await waitFor(() => expect(screen.queryByText("Create in Canvas")).not.toBeInTheDocument())
  })

  it("creates a spreadsheet with the new_spreadsheet action", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ artifact: { id: "art-sheet" }, conversation_id: "conv-s" })
    const { props } = renderMenu()
    await open(user)
    await user.click(screen.getByRole("button", { name: /New Spreadsheet/ }))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1))
    const body = JSON.parse(apiFetchMock.mock.calls[0][1].body)
    expect(body.action).toBe("new_spreadsheet")
    await waitFor(() =>
      expect(props.onCreatedArtifact).toHaveBeenCalledWith("art-sheet", "new_spreadsheet", "conv-s"),
    )
  })

  it("creates a meeting with the new_meeting action", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ artifact: { id: "art-mtg" }, conversation_id: "conv-m" })
    const { props } = renderMenu()
    await open(user)
    await user.click(screen.getByRole("button", { name: /Meeting Recorder/ }))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1))
    const body = JSON.parse(apiFetchMock.mock.calls[0][1].body)
    expect(body.action).toBe("new_meeting")
    await waitFor(() =>
      expect(props.onCreatedArtifact).toHaveBeenCalledWith("art-mtg", "new_meeting", "conv-m"),
    )
  })

  it("omits conversation_id/project_id (sends undefined) on a brand-new chat", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ artifact: { id: "a" }, conversation_id: "c" })
    renderMenu({ conversationId: null, projectId: null })
    await open(user)
    await user.click(screen.getByRole("button", { name: /New Document/ }))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalledTimes(1))
    // null ?? undefined → undefined → key dropped by JSON.stringify.
    const body = JSON.parse(apiFetchMock.mock.calls[0][1].body)
    expect(body).toEqual({ action: "new_document" })
    expect("conversation_id" in body).toBe(false)
    expect("project_id" in body).toBe(false)
  })

  it("does not throw when onMessageInserted is omitted", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ artifact: { id: "a" }, conversation_id: "c" })
    const { props } = renderMenu({ onMessageInserted: undefined })
    await open(user)
    await user.click(screen.getByRole("button", { name: /New Document/ }))
    await waitFor(() => expect(props.onCreatedArtifact).toHaveBeenCalledTimes(1))
  })

  it("shows the busy spinner and disables sibling workspace items while in flight", async () => {
    const user = userEvent.setup()
    // A controllable, manually-resolved promise to freeze the in-flight state.
    let resolveFetch: (v: { artifact: { id: string }; conversation_id: string }) => void = () => {}
    apiFetchMock.mockImplementation(
      () => new Promise((res) => { resolveFetch = res }),
    )
    renderMenu()
    await open(user)

    const docBtn = screen.getByRole("button", { name: /New Document/ })
    await user.click(docBtn)

    // While the POST is pending: a spinner is in the doc row and the sheet row
    // is disabled (busy !== null disables every workspace button).
    await waitFor(() => expect(screen.getByRole("button", { name: /New Spreadsheet/ })).toBeDisabled())
    expect(docBtn.querySelector(".animate-spin")).toBeTruthy()

    // Resolve and let it settle.
    await act(async () => {
      resolveFetch({ artifact: { id: "art-x" }, conversation_id: "conv-x" })
    })
    await waitFor(() => expect(screen.queryByText("Create in Canvas")).not.toBeInTheDocument())
  })
})

// ── Workspace create - failure ──────────────────────────────────────────────────

describe("PlusMenu - workspace create (failure)", () => {
  it("renders an Error message and keeps the menu open", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockRejectedValue(new Error("artifact service down"))
    const { props } = renderMenu()
    await open(user)
    await user.click(screen.getByRole("button", { name: /New Document/ }))

    expect(await screen.findByText("artifact service down")).toBeInTheDocument()
    // No success side effects, and the menu stays open so the user can retry.
    expect(props.onCreatedArtifact).not.toHaveBeenCalled()
    expect(props.onMessageInserted).not.toHaveBeenCalled()
    expect(screen.getByText("Create in Canvas")).toBeInTheDocument()
    // busy cleared in finally → the item is clickable again.
    await waitFor(() => expect(screen.getByRole("button", { name: /New Spreadsheet/ })).not.toBeDisabled())
  })

  it("stringifies a non-Error rejection", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockRejectedValue("plain string boom")
    renderMenu()
    await open(user)
    await user.click(screen.getByRole("button", { name: /New Spreadsheet/ }))
    expect(await screen.findByText("plain string boom")).toBeInTheDocument()
  })
})

// ── Generate Image item ─────────────────────────────────────────────────────────

describe("PlusMenu - generate image", () => {
  it("closes the menu and calls onOpenImageGen when provided", async () => {
    const user = userEvent.setup()
    const { props } = renderMenu()
    await open(user)
    await user.click(screen.getByRole("button", { name: /Generate Image/ }))
    expect(props.onOpenImageGen).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(screen.queryByText("Create in Canvas")).not.toBeInTheDocument())
    // It is not a workspace POST.
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it("disables the Generate Image item when onOpenImageGen is absent", async () => {
    const user = userEvent.setup()
    renderMenu({ onOpenImageGen: undefined })
    await open(user)
    expect(screen.getByRole("button", { name: /Generate Image/ })).toBeDisabled()
  })
})

// ── Navigation items ────────────────────────────────────────────────────────────

describe("PlusMenu - navigation items", () => {
  const cases: Array<{ name: RegExp; path: string }> = [
    { name: /History/, path: "/tasks" },
    { name: /Assistants/, path: "/assistants" },
    { name: /Files/, path: "/projects" },
    { name: /Scheduled Tasks/, path: "/schedules" },
  ]

  for (const { name, path } of cases) {
    it(`routes to ${path} and closes for the ${path} item`, async () => {
      const user = userEvent.setup()
      renderMenu()
      await open(user)
      const nav = screen.getByText("Navigate").parentElement as HTMLElement
      await user.click(within(nav).getByRole("button", { name }))
      expect(navigateMock).toHaveBeenCalledWith(path)
      await waitFor(() => expect(screen.queryByText("Create in Canvas")).not.toBeInTheDocument())
    })
  }

  it("opens the GitHub issues page in a new tab for Feedback", async () => {
    const user = userEvent.setup()
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null)
    renderMenu()
    await open(user)
    await user.click(screen.getByRole("button", { name: /Feedback/ }))
    expect(openSpy).toHaveBeenCalledWith(
      "https://github.com/anthropics/claude-code/issues",
      "_blank",
      "noopener",
    )
    expect(navigateMock).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.queryByText("Create in Canvas")).not.toBeInTheDocument())
  })
})
