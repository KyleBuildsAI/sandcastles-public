/**
 * Coverage for ArtifactSwitcher - a tiny header dropdown that surfaces the
 * sibling artifacts of a conversation so the user can jump between them.
 *
 * Shape: a presentational COMPONENT that pulls its sibling list from a single
 * react-query read. There is exactly one external seam:
 *
 *   useQuery ["conv-artifacts", conversation_id]
 *     → apiFetch<{ artifacts: Artifact[] }>(
 *         `/v1/conversations/${conversation_id}/artifacts`)
 *
 * so we mock `../../../lib/api` apiFetch (one extra "../" because this test sits
 * in src/chat/canvas/__tests__/, one level below the module under test) and
 * wrap renders in a QueryClientProvider. No react-router, no file/canvas APIs.
 *
 * Branch surface exercised:
 *   - list.length <= 1 → returns null (zero, one, and undefined-data cases),
 *   - list.length > 1 → trigger button with the Layers icon + count + chevron,
 *   - closed dropdown → no panel; open on click → panel + "Open in Canvas"
 *     heading + one row per artifact,
 *   - toggle closed again by clicking the trigger a second time,
 *   - selecting a row → onSelect(id) fires with the row id AND the panel closes,
 *   - active-row highlight (a.id === artifact.id) vs the muted rows,
 *   - TYPE_ICONS lookup for every known artifact_type plus the FileText fallback
 *     for an unknown type,
 *   - the outside-click effect: mousedown outside the ref closes the panel, a
 *     mousedown inside the panel leaves it open, and the listener is torn down
 *     when the dropdown closes (so a later outside mousedown is a no-op).
 *
 * The Artifact type is large; a factory fills every required field and each test
 * overrides only what it asserts on.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"

// ── apiFetch seam ─────────────────────────────────────────────────────────────
vi.mock("../../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../../lib/api"
import { ArtifactSwitcher } from "../ArtifactSwitcher"
import type { Artifact } from "../../CanvasSidePanel"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ──────────────────────────────────────────────────────────────────

let idSeq = 0
function artifact(over: Partial<Artifact> = {}): Artifact {
  idSeq += 1
  return {
    id: `art-${idSeq}`,
    conversation_id: "conv-1",
    message_id: null,
    project_id: null,
    parent_folder_id: null,
    title: `Artifact ${idSeq}`,
    file_path: null,
    content: null,
    structured_data: null,
    source_file_path: null,
    artifact_type: "document",
    mime_type: null,
    renderer_type: "markdown",
    file_extension: null,
    export_paths: {},
    is_previewable: true,
    is_editable: true,
    auto_open_preference: "auto",
    is_saved_to_chat: false,
    is_saved_to_project: false,
    autosave_enabled: false,
    last_saved_at: null,
    status: "ready",
    error_message: null,
    version: 1,
    parent_artifact_id: null,
    version_note: null,
    created_by: "user",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...over,
  }
}

/** Route apiFetch to return a fixed sibling list (or never resolve). */
function wireApi(list: Artifact[] | "pending") {
  apiFetchMock.mockImplementation((path: string) => {
    if (/^\/v1\/conversations\/[^/]+\/artifacts$/.test(path)) {
      if (list === "pending") return new Promise(() => {})
      return Promise.resolve({ artifacts: list })
    }
    return Promise.resolve(undefined)
  })
}

// ── Harness ───────────────────────────────────────────────────────────────────

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0 },
    },
  })
}

function renderSwitcher(props: {
  artifact: Artifact
  onSelect?: (id: string) => void
}) {
  const onSelect = props.onSelect ?? vi.fn()
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const result = render(
    <ArtifactSwitcher artifact={props.artifact} onSelect={onSelect} />,
    { wrapper },
  )
  return { ...result, onSelect, client }
}

/** Wait for the trigger button (count badge) to appear once data lands. */
async function findTrigger() {
  return screen.findByTitle("Switch artifact")
}

beforeEach(() => {
  idSeq = 0
  apiFetchMock.mockReset()
})

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

// ── Null gate (<= 1 artifact) ─────────────────────────────────────────────────

describe("ArtifactSwitcher - null gate", () => {
  it("renders nothing while the query is still pending (data undefined → list empty)", () => {
    wireApi("pending")
    const { container } = renderSwitcher({ artifact: artifact() })
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByTitle("Switch artifact")).not.toBeInTheDocument()
  })

  it("renders nothing when the conversation has zero artifacts", async () => {
    wireApi([])
    const { container } = renderSwitcher({ artifact: artifact() })
    // Give the resolved query a tick; the gate still suppresses all output.
    await act(async () => {})
    expect(container).toBeEmptyDOMElement()
  })

  it("renders nothing when the conversation has exactly one artifact", async () => {
    const a = artifact({ id: "solo" })
    wireApi([a])
    const { container } = renderSwitcher({ artifact: a })
    await act(async () => {})
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByTitle("Switch artifact")).not.toBeInTheDocument()
  })

  it("requests the conversation's artifact endpoint with the conversation id", async () => {
    const a = artifact({ conversation_id: "conv-xyz" })
    wireApi([a, artifact({ conversation_id: "conv-xyz" })])
    renderSwitcher({ artifact: a })
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/conversations/conv-xyz/artifacts",
      ),
    )
  })
})

// ── Trigger button (> 1 artifact) ─────────────────────────────────────────────

describe("ArtifactSwitcher - trigger button", () => {
  it("renders a trigger showing the artifact count once more than one exists", async () => {
    const a = artifact()
    wireApi([a, artifact(), artifact()])
    renderSwitcher({ artifact: a })

    const trigger = await findTrigger()
    expect(trigger).toBeInTheDocument()
    // The count badge reflects list.length (3).
    expect(within(trigger).getByText("3")).toBeInTheDocument()
    // Dropdown panel is closed until the trigger is clicked.
    expect(screen.queryByText("Open in Canvas")).not.toBeInTheDocument()
  })
})

// ── Open / close toggling ─────────────────────────────────────────────────────

describe("ArtifactSwitcher - open + close", () => {
  it("opens the dropdown on click and lists every sibling artifact", async () => {
    const user = userEvent.setup()
    const a = artifact({ id: "a1", title: "First" })
    const b = artifact({ id: "b2", title: "Second" })
    wireApi([a, b])
    renderSwitcher({ artifact: a })

    const trigger = await findTrigger()
    await user.click(trigger)

    expect(screen.getByText("Open in Canvas")).toBeInTheDocument()
    expect(screen.getByText("First")).toBeInTheDocument()
    expect(screen.getByText("Second")).toBeInTheDocument()
  })

  it("toggles the dropdown closed when the trigger is clicked a second time", async () => {
    const user = userEvent.setup()
    const a = artifact()
    wireApi([a, artifact()])
    renderSwitcher({ artifact: a })

    const trigger = await findTrigger()
    await user.click(trigger)
    expect(screen.getByText("Open in Canvas")).toBeInTheDocument()

    await user.click(trigger)
    expect(screen.queryByText("Open in Canvas")).not.toBeInTheDocument()
  })
})

// ── Selecting an artifact ─────────────────────────────────────────────────────

describe("ArtifactSwitcher - selection", () => {
  it("fires onSelect with the row id and closes the dropdown", async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const a = artifact({ id: "active", title: "Active One" })
    const b = artifact({ id: "other", title: "Other One" })
    wireApi([a, b])
    renderSwitcher({ artifact: a, onSelect })

    await user.click(await findTrigger())
    await user.click(screen.getByText("Other One"))

    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledWith("other")
    // Selecting collapses the panel.
    expect(screen.queryByText("Open in Canvas")).not.toBeInTheDocument()
  })

  it("marks the currently-open artifact row as active and others as muted", async () => {
    const user = userEvent.setup()
    const a = artifact({ id: "active", title: "Active Row" })
    const b = artifact({ id: "other", title: "Muted Row" })
    wireApi([a, b])
    renderSwitcher({ artifact: a })

    await user.click(await findTrigger())

    const activeRow = screen.getByText("Active Row").closest("button")
    const mutedRow = screen.getByText("Muted Row").closest("button")
    expect(activeRow).not.toBeNull()
    expect(mutedRow).not.toBeNull()
    // Active row carries the elevated highlight classes; muted row does not.
    // Both rows share the `hover:bg-sc-elevated` utility, so we match the active
    // highlight via an exact class token rather than a substring.
    const activeTokens = activeRow!.className.split(/\s+/)
    const mutedTokens = mutedRow!.className.split(/\s+/)
    expect(activeTokens).toContain("bg-sc-elevated")
    expect(activeTokens).toContain("text-sc-text")
    expect(mutedTokens).toContain("text-sc-muted")
    // The muted row never gets the static (non-hover) highlight token.
    expect(mutedTokens).not.toContain("bg-sc-elevated")
    expect(mutedTokens).not.toContain("text-sc-text")
  })
})

// ── Type icons + fallback ─────────────────────────────────────────────────────

describe("ArtifactSwitcher - type icons", () => {
  it("renders a row per artifact_type including an unknown type that falls back", async () => {
    const user = userEvent.setup()
    const active = artifact({ id: "act", title: "Active", artifact_type: "document" })
    const rows = [
      active,
      artifact({ title: "Sheet", artifact_type: "spreadsheet" }),
      artifact({ title: "Rec", artifact_type: "meeting_recording" }),
      artifact({ title: "Transcript", artifact_type: "transcript" }),
      artifact({ title: "Notes", artifact_type: "notes" }),
      artifact({ title: "Page", artifact_type: "html" }),
      artifact({ title: "Component", artifact_type: "react" }),
      artifact({ title: "Doc", artifact_type: "markdown" }),
      artifact({ title: "Mystery", artifact_type: "totally_unknown_type" }),
    ]
    wireApi(rows)
    renderSwitcher({ artifact: active })

    await user.click(await findTrigger())

    // Every titled row rendered (icon lookup ran for known + fallback types).
    for (const r of rows) {
      expect(screen.getByText(r.title)).toBeInTheDocument()
    }
    // The per-row type tag is shown (use getAllByText since the type label and
    // the title can collide for some fixtures; assert the unknown type tag).
    expect(screen.getByText("totally_unknown_type")).toBeInTheDocument()
    // Each row should have at least one rendered SVG icon (known icon or the
    // FileText fallback for the unknown type).
    const mysteryRow = screen.getByText("Mystery").closest("button")
    expect(mysteryRow!.querySelector("svg")).not.toBeNull()
  })
})

// ── Outside-click effect ──────────────────────────────────────────────────────

describe("ArtifactSwitcher - outside-click close", () => {
  it("closes the dropdown when a mousedown lands outside the component", async () => {
    const user = userEvent.setup()
    const a = artifact()
    wireApi([a, artifact()])
    renderSwitcher({ artifact: a })

    await user.click(await findTrigger())
    expect(screen.getByText("Open in Canvas")).toBeInTheDocument()

    // A mousedown on the document body (outside the ref) closes the panel.
    const outside = document.createElement("div")
    document.body.appendChild(outside)
    act(() => {
      outside.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true }),
      )
    })
    await waitFor(() =>
      expect(screen.queryByText("Open in Canvas")).not.toBeInTheDocument(),
    )
    outside.remove()
  })

  it("keeps the dropdown open when the mousedown is inside the panel", async () => {
    const user = userEvent.setup()
    const a = artifact()
    wireApi([a, artifact()])
    renderSwitcher({ artifact: a })

    await user.click(await findTrigger())
    const heading = screen.getByText("Open in Canvas")

    // mousedown that originates inside the ref subtree must NOT close.
    act(() => {
      heading.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }))
    })
    expect(screen.getByText("Open in Canvas")).toBeInTheDocument()
  })

  it("tears down the listener after closing so a later outside mousedown is inert", async () => {
    const user = userEvent.setup()
    const removeSpy = vi.spyOn(document, "removeEventListener")
    const a = artifact()
    wireApi([a, artifact()])
    renderSwitcher({ artifact: a })

    const trigger = await findTrigger()
    // Open then close via the trigger; the effect cleanup must remove the
    // mousedown listener it added while open.
    await user.click(trigger)
    await user.click(trigger)
    expect(screen.queryByText("Open in Canvas")).not.toBeInTheDocument()

    expect(removeSpy).toHaveBeenCalledWith("mousedown", expect.any(Function))

    // A subsequent outside mousedown does nothing (panel already closed).
    act(() => {
      document.body.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true }),
      )
    })
    expect(screen.queryByText("Open in Canvas")).not.toBeInTheDocument()
  })
})
