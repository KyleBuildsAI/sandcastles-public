/**
 * CanvasSidePanel - chat-attached artifact viewer coverage.
 *
 * The module is a COMPONENT module: it exports `CanvasSidePanel` (a
 * react-query-backed panel) plus the small inline `ArtifactCard`. The
 * panel:
 *   - useQuery(["artifact", id, refreshKey]) → apiFetch(`/v1/artifacts/:id`)
 *     for the detail row + version history.
 *   - PreviewTab / CodeTab issue their own useQuery that hits global
 *     `fetch(serveUrl)` to pull file-backed text (markdown / svg /
 *     mermaid / code).
 *   - Renders by renderer_type (iframe / markdown / svg / image / pdf /
 *     mermaid / external / none / document / spreadsheet / meeting).
 *   - Tabs: Preview / Code / Errors / Versions / Notes.
 *   - Header actions: refresh, open-in-browser (window.open), copy-path
 *     (navigator.clipboard), expand toggle, close.
 *
 * Seams we mock:
 *   - `../../lib/api` apiFetch → vi.fn routed per test (detail row shape).
 *   - global `fetch` → vi.fn for the /serve text fetches (Preview/Code).
 *   - `react-markdown` / `remark-gfm` → light stand-ins (real ESM stack is
 *     heavy and irrelevant to this module's own branches).
 *   - The six `./canvas/*` collaborators (DocumentEditor, SpreadsheetEditor,
 *     MeetingRecorder, ExportMenu, SaveToProjectMenu, ArtifactSwitcher) →
 *     test-id stand-ins. They carry their own audio / api / query deps; the
 *     panel only needs to know it mounted them.
 *   - navigator.clipboard.writeText + window.open → spies for the header
 *     actions.
 *
 * No audio / canvas / speech APIs are touched in THIS file (those live in
 * MeetingRecorder, which we mock), so no global DSP stubs are needed here.
 *
 * Lives in src/chat/__tests__/, so the SUT is "../CanvasSidePanel", lib gains
 * one extra "../" → "../../lib/api", and canvas siblings → "../canvas/*".
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../lib/api", () => ({ apiFetch: vi.fn() }))

// ── react-markdown / remark-gfm: light stand-ins ─────────────────────────────
vi.mock("react-markdown", () => ({
  default: ({ children }: { children: ReactNode }) => <div data-testid="markdown">{children}</div>,
}))
vi.mock("remark-gfm", () => ({ default: () => null }))

// ── canvas collaborators: test-id stand-ins ──────────────────────────────────
vi.mock("../canvas/DocumentEditor", () => ({
  DocumentEditor: ({ artifact }: { artifact: { id: string } }) => (
    <div data-testid="document-editor">doc:{artifact.id}</div>
  ),
}))
vi.mock("../canvas/SpreadsheetEditor", () => ({
  SpreadsheetEditor: ({ artifact }: { artifact: { id: string } }) => (
    <div data-testid="spreadsheet-editor">sheet:{artifact.id}</div>
  ),
}))
vi.mock("../canvas/MeetingRecorder", () => ({
  MeetingRecorder: ({ artifact }: { artifact: { id: string } }) => (
    <div data-testid="meeting-recorder">meeting:{artifact.id}</div>
  ),
}))
vi.mock("../canvas/ExportMenu", () => ({
  ExportMenu: ({ artifact }: { artifact: { id: string } }) => (
    <div data-testid="export-menu">export:{artifact.id}</div>
  ),
}))
vi.mock("../canvas/SaveToProjectMenu", () => ({
  SaveToProjectMenu: ({ artifact }: { artifact: { id: string } }) => (
    <div data-testid="save-to-project">save:{artifact.id}</div>
  ),
}))
vi.mock("../canvas/ArtifactSwitcher", () => ({
  ArtifactSwitcher: ({ artifact, onSelect }: { artifact: { id: string }; onSelect: (id: string) => void }) => (
    <button data-testid="artifact-switcher" onClick={() => onSelect("other-id")}>switch:{artifact.id}</button>
  ),
}))

import { apiFetch } from "../../lib/api"
import { CanvasSidePanel, ArtifactCard, type Artifact } from "../CanvasSidePanel"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

function artifact(over: Partial<Artifact> = {}): Artifact {
  return {
    id: "art-1",
    conversation_id: "conv-abcdef1234567890",
    message_id: null,
    project_id: null,
    parent_folder_id: null,
    title: "My Artifact",
    file_path: null,
    content: null,
    structured_data: null,
    source_file_path: null,
    artifact_type: "html",
    mime_type: "text/html",
    renderer_type: "iframe",
    file_extension: "html",
    export_paths: {},
    is_previewable: true,
    is_editable: false,
    auto_open_preference: "auto",
    is_saved_to_chat: true,
    is_saved_to_project: false,
    autosave_enabled: false,
    last_saved_at: null,
    status: "ready",
    error_message: null,
    version: 3,
    parent_artifact_id: null,
    version_note: null,
    created_by: "agent",
    created_at: "2026-05-01T12:00:00.000Z",
    updated_at: "2026-05-01T13:00:00.000Z",
    ...over,
  }
}

interface DetailOpts {
  artifact?: Artifact
  history?: Artifact[]
  reject?: Error
}

/** Route apiFetch for the detail query. */
function wireDetail(opts: DetailOpts = {}) {
  apiFetchMock.mockImplementation((path: string) => {
    if (typeof path === "string" && path.startsWith("/v1/artifacts/")) {
      if (opts.reject) return Promise.reject(opts.reject)
      const a = opts.artifact ?? artifact()
      return Promise.resolve({ artifact: a, history: opts.history ?? [a] })
    }
    return Promise.resolve(undefined)
  })
}

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
}

function renderPanel(props: Partial<Parameters<typeof CanvasSidePanel>[0]> = {}) {
  const onClose = vi.fn()
  const onToggleExpand = vi.fn()
  const onSelectArtifact = props.onSelectArtifact
  const client = makeClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const utils = render(
    <CanvasSidePanel
      artifactId="art-1"
      expanded={false}
      onClose={onClose}
      onToggleExpand={onToggleExpand}
      {...props}
    />,
    { wrapper },
  )
  return { ...utils, onClose, onToggleExpand, onSelectArtifact }
}

function renderCard(props: Partial<Parameters<typeof ArtifactCard>[0]> = {}) {
  const onOpen = vi.fn()
  const utils = render(<ArtifactCard artifact={artifact()} onOpen={onOpen} {...props} />)
  return { ...utils, onOpen }
}

// ── window / navigator spies ─────────────────────────────────────────────────
const openSpy = vi.fn()
const writeTextMock = vi.fn(async () => {})

beforeEach(() => {
  apiFetchMock.mockReset()
  wireDetail()
  openSpy.mockReset()
  writeTextMock.mockReset()
  writeTextMock.mockResolvedValue(undefined)
  vi.stubGlobal("open", openSpy)
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: writeTextMock },
    configurable: true,
    writable: true,
  })
  // Default /serve text fetch.
  globalThis.fetch = vi.fn(async () =>
    new Response("served-text-body", { status: 200 }),
  ) as unknown as typeof globalThis.fetch
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

// ── Guard + header ───────────────────────────────────────────────────────────

describe("CanvasSidePanel - guard + header", () => {
  it("renders nothing when artifactId is empty", () => {
    const client = makeClient()
    const { container } = render(
      <QueryClientProvider client={client}>
        <CanvasSidePanel artifactId="" expanded={false} onClose={vi.fn()} onToggleExpand={vi.fn()} />
      </QueryClientProvider>,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it("shows the loading title before data, then the artifact title + type + version", async () => {
    wireDetail({ artifact: artifact({ title: "Quarterly Plan", artifact_type: "html", version: 7, file_path: "/canvas/plan.html" }) })
    renderPanel()
    expect(screen.getByText("Loading…")).toBeInTheDocument()

    expect(await screen.findByText("Quarterly Plan")).toBeInTheDocument()
    expect(screen.getByText("html")).toBeInTheDocument()
    expect(screen.getByText("· v7")).toBeInTheDocument()
    // file_path appears in the header sub-row.
    expect(screen.getByText("/canvas/plan.html")).toBeInTheDocument()
  })

  it("mounts switcher / save / export only once the artifact has loaded and onSelectArtifact is set", async () => {
    const onSelectArtifact = vi.fn()
    renderPanel({ onSelectArtifact })
    expect(await screen.findByTestId("artifact-switcher")).toBeInTheDocument()
    expect(screen.getByTestId("save-to-project")).toBeInTheDocument()
    expect(screen.getByTestId("export-menu")).toBeInTheDocument()

    await userEvent.click(screen.getByTestId("artifact-switcher"))
    expect(onSelectArtifact).toHaveBeenCalledWith("other-id")
  })

  it("omits the ArtifactSwitcher when onSelectArtifact is not provided", async () => {
    renderPanel()
    await screen.findByText("My Artifact")
    expect(screen.queryByTestId("artifact-switcher")).not.toBeInTheDocument()
    // save / export still render.
    expect(screen.getByTestId("save-to-project")).toBeInTheDocument()
  })

  it("refresh bumps the query: refetch fires and apiFetch is called again", async () => {
    renderPanel()
    await screen.findByText("My Artifact")
    apiFetchMock.mockClear()
    await userEvent.click(screen.getByTitle("Refresh"))
    await waitFor(() => expect(apiFetchMock).toHaveBeenCalled())
  })

  it("open-in-browser opens the serve URL with the current refresh version", async () => {
    renderPanel()
    await screen.findByText("My Artifact")
    await userEvent.click(screen.getByTitle("Open in browser"))
    expect(openSpy).toHaveBeenCalledWith("/v1/artifacts/art-1/serve?v=0", "_blank", "noopener")
  })

  it("copy-path writes file_path to the clipboard, flips the icon, then resets after the timeout", async () => {
    wireDetail({ artifact: artifact({ file_path: "/canvas/doc.md" }) })
    renderPanel()
    await screen.findByText("My Artifact")
    await userEvent.click(screen.getByTitle("Copy path"))
    expect(writeTextMock).toHaveBeenCalledWith("/canvas/doc.md")
    // Check icon shows after success.
    await waitFor(() =>
      expect(screen.getByTitle("Copy path").querySelector(".text-emerald-400")).toBeTruthy(),
    )
    // Resets after the real 1500ms timeout (give waitFor headroom).
    await waitFor(
      () => expect(screen.getByTitle("Copy path").querySelector(".text-emerald-400")).toBeFalsy(),
      { timeout: 2500 },
    )
  })

  it("copy falls back to the artifact id (and 'Copy artifact id' title) when there is no file_path", async () => {
    wireDetail({ artifact: artifact({ id: "art-XYZ", file_path: null }) })
    renderPanel()
    await screen.findByText("My Artifact")
    const btn = screen.getByTitle("Copy artifact id")
    await userEvent.click(btn)
    expect(writeTextMock).toHaveBeenCalledWith("art-XYZ")
  })

  it("swallows a clipboard write rejection without throwing", async () => {
    writeTextMock.mockRejectedValueOnce(new Error("denied"))
    wireDetail({ artifact: artifact({ file_path: "/canvas/doc.md" }) })
    renderPanel()
    await screen.findByText("My Artifact")
    await userEvent.click(screen.getByTitle("Copy path"))
    expect(writeTextMock).toHaveBeenCalled()
    // No emerald check icon since the write threw.
    await waitFor(() =>
      expect(screen.getByTitle("Copy path").querySelector(".text-emerald-400")).toBeFalsy(),
    )
  })

  it("toggle-expand and close call their handlers; expanded applies the fixed overlay class", async () => {
    const { onToggleExpand, onClose, container } = renderPanel({ expanded: true })
    await screen.findByText("My Artifact")
    expect(container.querySelector(".fixed.inset-0.z-50")).toBeTruthy()
    // expanded → Collapse title + Minimize icon path.
    await userEvent.click(screen.getByTitle("Collapse"))
    expect(onToggleExpand).toHaveBeenCalled()
    await userEvent.click(screen.getByTitle("Close canvas"))
    expect(onClose).toHaveBeenCalled()
  })

  it("collapsed panel shows the Expand title (Maximize icon path)", async () => {
    renderPanel({ expanded: false })
    await screen.findByText("My Artifact")
    expect(screen.getByTitle("Expand")).toBeInTheDocument()
  })
})

// ── Loading / error body ─────────────────────────────────────────────────────

describe("CanvasSidePanel - loading + error states", () => {
  it("shows the loading body before the detail query resolves", () => {
    // Never-resolving detail keeps isLoading true.
    apiFetchMock.mockImplementation(() => new Promise(() => {}))
    renderPanel()
    expect(screen.getByText("Loading artifact…")).toBeInTheDocument()
  })

  it("renders the error state with the thrown message when the detail query rejects", async () => {
    wireDetail({ reject: new Error("boom from server") })
    renderPanel()
    expect(await screen.findByText("Couldn't load artifact")).toBeInTheDocument()
    expect(screen.getByText("boom from server")).toBeInTheDocument()
  })
})

// ── Workspace renderers (no tabs) ────────────────────────────────────────────

describe("CanvasSidePanel - workspace renderers", () => {
  it("renders DocumentEditor for renderer_type document (no tab bar)", async () => {
    wireDetail({ artifact: artifact({ renderer_type: "document" }) })
    renderPanel()
    expect(await screen.findByTestId("document-editor")).toBeInTheDocument()
    expect(screen.queryByText("Preview")).not.toBeInTheDocument()
  })

  it("renders SpreadsheetEditor for renderer_type spreadsheet", async () => {
    wireDetail({ artifact: artifact({ renderer_type: "spreadsheet" }) })
    renderPanel()
    expect(await screen.findByTestId("spreadsheet-editor")).toBeInTheDocument()
  })

  it("renders MeetingRecorder for renderer_type meeting", async () => {
    wireDetail({ artifact: artifact({ renderer_type: "meeting" }) })
    renderPanel()
    expect(await screen.findByTestId("meeting-recorder")).toBeInTheDocument()
  })
})

// ── Tabs ─────────────────────────────────────────────────────────────────────

describe("CanvasSidePanel - tab switching", () => {
  it("renders all five tabs and defaults to Preview", async () => {
    renderPanel()
    await screen.findByText("My Artifact")
    for (const label of ["Preview", "Code", "Errors", "Notes"]) {
      expect(screen.getByText(label)).toBeInTheDocument()
    }
    // Versions label has a count suffix when history > 1; with 1 it is just "Versions".
    expect(screen.getByText("Versions")).toBeInTheDocument()
  })

  it("adds a count to the Versions label when history has more than one entry", async () => {
    const a = artifact()
    wireDetail({ artifact: a, history: [a, artifact({ id: "old", version: 2 })] })
    renderPanel()
    expect(await screen.findByText("Versions 2")).toBeInTheDocument()
  })

  it("marks the Errors tab as warn when the artifact status is error", async () => {
    wireDetail({ artifact: artifact({ status: "error" }) })
    renderPanel()
    await screen.findByText("My Artifact")
    const errorsTab = screen.getByText("Errors").closest("button") as HTMLElement
    expect(errorsTab.className).toContain("text-amber-300")
  })

  it("clicking Code, Errors, Versions, Notes activates each tab", async () => {
    const user = userEvent.setup()
    wireDetail({ artifact: artifact({ renderer_type: "code", content: "console.log(1)", mime_type: "text/plain" }) })
    renderPanel()
    await screen.findByText("My Artifact")

    await user.click(screen.getByText("Code"))
    expect(screen.getByText("console.log(1)")).toBeInTheDocument()

    await user.click(screen.getByText("Errors"))
    expect(screen.getByText("No errors recorded for this artifact.")).toBeInTheDocument()

    await user.click(screen.getByText("Versions"))
    expect(screen.getByText(/No earlier versions yet/)).toBeInTheDocument()

    await user.click(screen.getByText("Notes"))
    expect(screen.getByText("Renderer:")).toBeInTheDocument()
  })
})

// ── PreviewTab renderer branches ─────────────────────────────────────────────

describe("CanvasSidePanel - PreviewTab renderers", () => {
  it("iframe renderer renders a sandboxed iframe pointing at the serve URL", async () => {
    wireDetail({ artifact: artifact({ renderer_type: "iframe", title: "App" }) })
    const { container } = renderPanel()
    const iframe = (await waitFor(() => {
      const el = container.querySelector('iframe[title^="Canvas preview"]')
      expect(el).toBeTruthy()
      return el
    })) as HTMLIFrameElement
    expect(iframe.getAttribute("sandbox")).toContain("allow-scripts")
    expect(iframe.getAttribute("src")).toBe("/v1/artifacts/art-1/serve?v=0")
    expect(iframe.getAttribute("title")).toBe("Canvas preview: App")
  })

  // NOTE: the iframe/external `onError → setIframeError` branch (and the
  // resulting "Preview error" ErrorBlock) is genuinely not drivable in jsdom -
  // React never delivers a load-error event to an <iframe> onError handler
  // under jsdom (verified: neither fireEvent.error nor dispatchEvent fires it).
  // The ErrorBlock UI itself is exercised via the error_message path in the
  // ErrorsTab suite below.

  it("markdown renderer with inline content renders through react-markdown", async () => {
    wireDetail({ artifact: artifact({ renderer_type: "markdown", content: "# Heading", mime_type: "text/markdown" }) })
    renderPanel()
    const md = await screen.findByTestId("markdown")
    expect(md).toHaveTextContent("# Heading")
  })

  it("markdown renderer with no inline content fetches /serve text and renders it", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response("# From Serve", { status: 200 }),
    ) as unknown as typeof globalThis.fetch
    wireDetail({ artifact: artifact({ renderer_type: "markdown", content: null, mime_type: "text/markdown" }) })
    renderPanel()
    expect((await screen.findByTestId("markdown"))).toHaveTextContent("# From Serve")
    expect(globalThis.fetch).toHaveBeenCalledWith("/v1/artifacts/art-1/serve?v=0", { credentials: "include" })
  })

  it("markdown renderer shows Loading… while the serve text fetch is pending", async () => {
    globalThis.fetch = vi.fn(() => new Promise(() => {})) as unknown as typeof globalThis.fetch
    wireDetail({ artifact: artifact({ renderer_type: "markdown", content: null }) })
    renderPanel()
    await screen.findByText("My Artifact")
    // The body's Loading… (markdown text not yet available).
    expect(await screen.findByText("Loading…")).toBeInTheDocument()
  })

  it("svg renderer injects fetched markup via dangerouslySetInnerHTML", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response("<svg><circle/></svg>", { status: 200 }),
    ) as unknown as typeof globalThis.fetch
    wireDetail({ artifact: artifact({ renderer_type: "svg", content: null, mime_type: "image/svg+xml" }) })
    const { container } = renderPanel()
    await waitFor(() => expect(container.querySelector("svg circle")).toBeTruthy())
  })

  it("image renderer renders an <img> pointing at the serve URL", async () => {
    wireDetail({ artifact: artifact({ renderer_type: "image", title: "Pic", mime_type: "image/png" }) })
    const { container } = renderPanel()
    const img = (await waitFor(() => {
      const el = container.querySelector("img")
      expect(el).toBeTruthy()
      return el
    })) as HTMLImageElement
    expect(img.getAttribute("src")).toBe("/v1/artifacts/art-1/serve?v=0")
    expect(img.getAttribute("alt")).toBe("Pic")
  })

  it("pdf renderer renders an <embed> of type application/pdf", async () => {
    wireDetail({ artifact: artifact({ renderer_type: "pdf", mime_type: "application/pdf" }) })
    const { container } = renderPanel()
    await waitFor(() => {
      const embed = container.querySelector('embed[type="application/pdf"]')
      expect(embed).toBeTruthy()
    })
  })

  it("mermaid renderer shows the source hint and the fetched mermaid text in a <pre>", async () => {
    globalThis.fetch = vi.fn(async () =>
      new Response("graph TD; A-->B", { status: 200 }),
    ) as unknown as typeof globalThis.fetch
    wireDetail({ artifact: artifact({ renderer_type: "mermaid", content: null }) })
    renderPanel()
    expect(await screen.findByText("graph TD; A-->B")).toBeInTheDocument()
    expect(screen.getByText(/Mermaid source/)).toBeInTheDocument()
  })

  it("external renderer renders a sandboxed iframe pointing at file_path", async () => {
    wireDetail({ artifact: artifact({ renderer_type: "external", file_path: "https://example.com/page", title: "Ext" }) })
    const { container } = renderPanel()
    const iframe = (await waitFor(() => {
      const el = container.querySelector('iframe[title^="External preview"]')
      expect(el).toBeTruthy()
      return el
    })) as HTMLIFrameElement
    expect(iframe.getAttribute("src")).toBe("https://example.com/page")
    expect(iframe.getAttribute("sandbox")).toContain("allow-scripts")
    expect(iframe.getAttribute("title")).toBe("External preview: Ext")
  })

  it("non-previewable artifact shows the Not previewable empty state", async () => {
    wireDetail({ artifact: artifact({ is_previewable: false, mime_type: "application/zip", artifact_type: "archive" }) })
    renderPanel()
    expect(await screen.findByText("Not previewable")).toBeInTheDocument()
    expect(screen.getByText(/switch to the Code tab/)).toBeInTheDocument()
  })

  it("renderer_type none (but previewable) falls through to Not previewable", async () => {
    wireDetail({ artifact: artifact({ renderer_type: "none", is_previewable: true, mime_type: null, artifact_type: "thing" }) })
    renderPanel()
    expect(await screen.findByText("Not previewable")).toBeInTheDocument()
  })
})

// ── CodeTab branches ─────────────────────────────────────────────────────────

describe("CanvasSidePanel - CodeTab", () => {
  it("shows inline text content directly", async () => {
    const user = userEvent.setup()
    wireDetail({ artifact: artifact({ renderer_type: "code", content: "const x = 1", mime_type: "text/plain" }) })
    renderPanel()
    await screen.findByText("My Artifact")
    await user.click(screen.getByText("Code"))
    expect(screen.getByText("const x = 1")).toBeInTheDocument()
  })

  it("fetches /serve text for a file-backed text artifact with no inline content", async () => {
    const user = userEvent.setup()
    globalThis.fetch = vi.fn(async () =>
      new Response("fetched source", { status: 200 }),
    ) as unknown as typeof globalThis.fetch
    wireDetail({ artifact: artifact({ renderer_type: "code", content: null, mime_type: "application/json" }) })
    renderPanel()
    await screen.findByText("My Artifact")
    await user.click(screen.getByText("Code"))
    expect(await screen.findByText("fetched source")).toBeInTheDocument()
  })

  it("shows the binary-file hint when the mime type is non-text and there is no inline content", async () => {
    const user = userEvent.setup()
    wireDetail({ artifact: artifact({ renderer_type: "code", content: null, mime_type: "application/octet-stream" }) })
    renderPanel()
    await screen.findByText("My Artifact")
    await user.click(screen.getByText("Code"))
    expect(screen.getByText(/Binary file \(application\/octet-stream\)/)).toBeInTheDocument()
  })

  it("treats unknown mime type as the binary branch label", async () => {
    const user = userEvent.setup()
    wireDetail({ artifact: artifact({ renderer_type: "code", content: null, mime_type: null }) })
    renderPanel()
    await screen.findByText("My Artifact")
    await user.click(screen.getByText("Code"))
    expect(screen.getByText(/Binary file \(unknown type\)/)).toBeInTheDocument()
  })
})

// ── ErrorsTab branches ───────────────────────────────────────────────────────

describe("CanvasSidePanel - ErrorsTab", () => {
  it("shows the recorded error message when error_message is set", async () => {
    const user = userEvent.setup()
    wireDetail({ artifact: artifact({ status: "ready", error_message: "compile failed at line 4" }) })
    renderPanel()
    await screen.findByText("My Artifact")
    await user.click(screen.getByText("Errors"))
    expect(screen.getByText("Recorded error")).toBeInTheDocument()
    expect(screen.getByText("compile failed at line 4")).toBeInTheDocument()
  })

  it("shows the no-errors copy when status is fine and there is no error message", async () => {
    const user = userEvent.setup()
    wireDetail({ artifact: artifact({ status: "ready", error_message: null }) })
    renderPanel()
    await screen.findByText("My Artifact")
    await user.click(screen.getByText("Errors"))
    expect(screen.getByText("No errors recorded for this artifact.")).toBeInTheDocument()
  })
})

// ── VersionsTab branches ─────────────────────────────────────────────────────

describe("CanvasSidePanel - VersionsTab", () => {
  it("shows the empty copy when there is at most one version", async () => {
    const user = userEvent.setup()
    renderPanel()
    await screen.findByText("My Artifact")
    await user.click(screen.getByText("Versions"))
    expect(screen.getByText(/No earlier versions yet/)).toBeInTheDocument()
  })

  it("lists each version, marks the first as current, and renders the version note", async () => {
    const user = userEvent.setup()
    const a = artifact({ id: "v3", version: 3, version_note: "latest tweak", created_by: "agent" })
    const old = artifact({ id: "v2", version: 2, version_note: "first cut", created_by: "alex" })
    wireDetail({ artifact: a, history: [a, old] })
    renderPanel()
    await screen.findByText("My Artifact")
    await user.click(screen.getByText("Versions 2"))
    expect(screen.getByText("v3")).toBeInTheDocument()
    expect(screen.getByText("v2")).toBeInTheDocument()
    expect(screen.getByText("current")).toBeInTheDocument()
    expect(screen.getByText("latest tweak")).toBeInTheDocument()
    expect(screen.getByText("first cut")).toBeInTheDocument()
    expect(screen.getByText("by alex")).toBeInTheDocument()
  })
})

// ── NotesTab branches ────────────────────────────────────────────────────────

describe("CanvasSidePanel - NotesTab", () => {
  it("renders the core metadata rows and omits project/message when null", async () => {
    const user = userEvent.setup()
    wireDetail({ artifact: artifact({ project_id: null, message_id: null }) })
    renderPanel()
    await screen.findByText("My Artifact")
    await user.click(screen.getByText("Notes"))
    expect(screen.getByText("Created by:")).toBeInTheDocument()
    expect(screen.getByText("Renderer:")).toBeInTheDocument()
    expect(screen.getByText("MIME:")).toBeInTheDocument()
    expect(screen.queryByText("Project:")).not.toBeInTheDocument()
    expect(screen.queryByText("Message:")).not.toBeInTheDocument()
  })

  it("renders project and message rows (truncated ids) when present, and a dash for missing mime", async () => {
    const user = userEvent.setup()
    wireDetail({
      artifact: artifact({
        project_id: "proj-abcdef1234",
        message_id: "msg-abcdef1234",
        mime_type: null,
      }),
    })
    renderPanel()
    await screen.findByText("My Artifact")
    await user.click(screen.getByText("Notes"))
    expect(screen.getByText("Project:")).toBeInTheDocument()
    expect(screen.getByText("Message:")).toBeInTheDocument()
    // mime null → "-" appears in the MIME row.
    expect(screen.getByText("-")).toBeInTheDocument()
  })
})

// ── ArtifactCard ─────────────────────────────────────────────────────────────

describe("ArtifactCard", () => {
  it("renders title, humanized type, status badge, and the Open button (open handler fires)", async () => {
    const { onOpen } = renderCard({ artifact: artifact({ title: "Plan", artifact_type: "meeting_recording", status: "ready" }) })
    expect(screen.getByText("Plan")).toBeInTheDocument()
    // artifact_type "meeting_recording" → "meeting recording" (underscores → spaces).
    expect(screen.getByText("meeting recording")).toBeInTheDocument()
    expect(screen.getByText("ready")).toBeInTheDocument()
    await userEvent.click(screen.getByText("Open"))
    expect(onOpen).toHaveBeenCalled()
  })

  it("shows the project pill when saved to a project and the file path when present", () => {
    renderCard({ artifact: artifact({ is_saved_to_project: true, file_path: "/canvas/x.md" }) })
    expect(screen.getByText("project")).toBeInTheDocument()
    expect(screen.getByText("/canvas/x.md")).toBeInTheDocument()
  })

  it("renders the optional Copy / Reply / Remove buttons and wires their handlers", async () => {
    const user = userEvent.setup()
    const onReply = vi.fn()
    const onCopyPath = vi.fn()
    const onRemove = vi.fn()
    renderCard({ onReply, onCopyPath, onRemove })
    await user.click(screen.getByTitle("Copy path"))
    expect(onCopyPath).toHaveBeenCalled()
    await user.click(screen.getByTitle("Reply about this artifact"))
    expect(onReply).toHaveBeenCalled()
    await user.click(screen.getByTitle("Remove from chat"))
    expect(onRemove).toHaveBeenCalled()
  })

  it("omits the optional buttons when their handlers are absent", () => {
    renderCard()
    expect(screen.queryByTitle("Copy path")).not.toBeInTheDocument()
    expect(screen.queryByTitle("Reply about this artifact")).not.toBeInTheDocument()
    expect(screen.queryByTitle("Remove from chat")).not.toBeInTheDocument()
  })

  it("applies the error status badge color and falls back to default type icon/color for unknown types", () => {
    renderCard({ artifact: artifact({ status: "error", artifact_type: "totally_unknown_kind" }) })
    const badge = screen.getByText("error")
    expect(badge.className).toContain("bg-red-500/15")
    // Unknown type still renders the humanized label.
    expect(screen.getByText("totally unknown kind")).toBeInTheDocument()
  })

  it("applies the neutral badge color for a non-ready / non-error status", () => {
    renderCard({ artifact: artifact({ status: "pending" }) })
    const badge = screen.getByText("pending")
    expect(badge.className).toContain("bg-zinc-700/30")
  })

  it("renders the raw-open anchor pointing at the serve endpoint and the inline export menu", () => {
    renderCard({ artifact: artifact({ id: "card-art" }) })
    const link = screen.getByTitle("Open raw in browser") as HTMLAnchorElement
    expect(link.getAttribute("href")).toBe("/v1/artifacts/card-art/serve")
    expect(screen.getByTestId("export-menu")).toBeInTheDocument()
  })
})
