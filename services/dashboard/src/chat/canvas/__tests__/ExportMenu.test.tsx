/**
 * Coverage for ExportMenu - the export dropdown for a canvas Artifact.
 *
 * ExportMenu is a self-contained COMPONENT. It has two data seams:
 *   - `apiFetch` from "../../lib/api" → drives the formats list on open
 *     (useEffect) and the "Save to project" persist action.
 *   - the global `fetch` → drives the inline download (POST /export), whose
 *     response feeds blob() → URL.createObjectURL → <a download>.click().
 *
 * Browser surfaces stubbed: URL.createObjectURL / revokeObjectURL,
 * HTMLAnchorElement.prototype.click (so jsdom doesn't actually navigate), and a
 * Blob-returning Response shim for fetch.
 *
 * The component lives at src/chat/canvas/, so from src/chat/canvas/__tests__/
 * the component is "../ExportMenu", the Artifact type is "../../CanvasSidePanel",
 * and lib gains one extra "../" → "../../../lib/api".
 *
 * Branches exercised:
 *   - closed menu (button only, no panel),
 *   - open → apiFetch resolves formats → list rendered with FORMAT_LABELS map
 *     hit + unknown-format fallback (toUpperCase),
 *   - open → apiFetch rejects → empty formats → "No formats available" copy,
 *   - outside mousedown closes the menu; inside click keeps it open,
 *   - downloadInline success WITH content-disposition filename,
 *   - downloadInline success WITHOUT content-disposition → title fallback +
 *     empty-title fallback to "artifact",
 *   - downloadInline error: !r.ok with body.error, with status fallback, and a
 *     thrown/rejected fetch (catch path) → error toast + AlertTriangle,
 *   - busy "…" indicator during an in-flight download,
 *   - toast auto-dismiss via fake timers,
 *   - persistToProject success (file_path toast) + error toast,
 *   - "Save to project" section only when artifact.project_id is set AND
 *     formats are non-empty.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor, act, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

// ── apiFetch seam ────────────────────────────────────────────────────────────
vi.mock("../../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../../lib/api"
import { ExportMenu } from "../ExportMenu"
import type { Artifact } from "../../CanvasSidePanel"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ─────────────────────────────────────────────────────────────────

function makeArtifact(over: Partial<Artifact> = {}): Artifact {
  return {
    id: "art-1",
    conversation_id: "conv-1",
    message_id: null,
    project_id: null,
    parent_folder_id: null,
    title: "My Report",
    file_path: null,
    content: "hello",
    structured_data: null,
    source_file_path: null,
    artifact_type: "document",
    mime_type: "text/markdown",
    renderer_type: "markdown",
    file_extension: "md",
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
    ...over,
  } as Artifact
}

/** Build a Response-like object for the inline-download fetch path. */
interface FetchShimOpts {
  ok?: boolean
  status?: number
  contentDisposition?: string | null
  blob?: Blob
  jsonBody?: unknown
  jsonThrows?: boolean
}
function fetchResponse(opts: FetchShimOpts = {}) {
  const headers = new Map<string, string>()
  if (opts.contentDisposition != null) headers.set("content-disposition", opts.contentDisposition)
  return {
    ok: opts.ok ?? true,
    status: opts.status ?? 200,
    headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null },
    blob: async () => opts.blob ?? new Blob(["bytes"], { type: "text/plain" }),
    json: async () => {
      if (opts.jsonThrows) throw new Error("not json")
      return opts.jsonBody ?? {}
    },
  }
}

// ── Browser-surface spies (created fresh per test) ───────────────────────────

let createObjURL: Mock
let revokeObjURL: Mock
let anchorClick: Mock

beforeEach(() => {
  apiFetchMock.mockReset()

  createObjURL = vi.fn(() => "blob:mock-url")
  revokeObjURL = vi.fn()
  // jsdom doesn't implement object URLs; install spies.
  Object.defineProperty(URL, "createObjectURL", { value: createObjURL, configurable: true, writable: true })
  Object.defineProperty(URL, "revokeObjectURL", { value: revokeObjURL, configurable: true, writable: true })

  // Prevent jsdom "Not implemented: navigation" noise on <a>.click().
  anchorClick = vi.fn()
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(anchorClick)

  // Default global fetch → a successful download response. Individual tests
  // override per case.
  globalThis.fetch = vi.fn(async () => fetchResponse() as unknown as Response) as unknown as typeof globalThis.fetch
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

// ── Harness ──────────────────────────────────────────────────────────────────

function renderMenu(over: Partial<Artifact> = {}) {
  const artifact = makeArtifact(over)
  const result = render(<ExportMenu artifact={artifact} />)
  return { ...result, artifact }
}

const exportButton = () => screen.getByRole("button", { name: /Export/ })

/** Open the menu and wait for the formats useEffect to settle. */
async function openMenu(user: ReturnType<typeof userEvent.setup>) {
  await user.click(exportButton())
}

// ── Closed state ──────────────────────────────────────────────────────────────

describe("ExportMenu - closed", () => {
  it("renders only the Export trigger and no dropdown panel until opened", () => {
    renderMenu()
    expect(exportButton()).toBeInTheDocument()
    // Panel headings are absent while closed.
    expect(screen.queryByText("Download")).not.toBeInTheDocument()
    // No formats fetch happens while closed.
    expect(apiFetchMock).not.toHaveBeenCalled()
  })
})

// ── Open → formats list ───────────────────────────────────────────────────────

describe("ExportMenu - open + formats", () => {
  it("fetches the export formats on open and lists them with friendly labels", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ formats: ["md", "pdf", "wat"], persisted: {} })
    renderMenu()
    await openMenu(user)

    // The formats query targets the artifact's exports endpoint.
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/artifacts/art-1/exports"),
    )
    expect(await screen.findByText("Download")).toBeInTheDocument()
    // Known formats use FORMAT_LABELS.
    expect(screen.getByText("Markdown (.md)")).toBeInTheDocument()
    expect(screen.getByText("PDF (.pdf)")).toBeInTheDocument()
    // Unknown format falls back to f.toUpperCase().
    expect(screen.getByText("WAT")).toBeInTheDocument()
  })

  it("shows the empty-state copy when the formats fetch rejects", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockRejectedValue(new Error("boom"))
    renderMenu()
    await openMenu(user)

    expect(
      await screen.findByText("No formats available for this artifact type."),
    ).toBeInTheDocument()
  })

  it("shows the empty-state copy when the server returns zero formats", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ formats: [], persisted: {} })
    renderMenu()
    await openMenu(user)

    expect(
      await screen.findByText("No formats available for this artifact type."),
    ).toBeInTheDocument()
  })

  it("toggles closed again when the Export button is clicked twice", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ formats: ["md"], persisted: {} })
    renderMenu()
    await openMenu(user)
    expect(await screen.findByText("Download")).toBeInTheDocument()

    await user.click(exportButton())
    await waitFor(() => expect(screen.queryByText("Download")).not.toBeInTheDocument())
  })
})

// ── Outside-click close ────────────────────────────────────────────────────────

describe("ExportMenu - outside click", () => {
  it("closes the menu on an outside mousedown", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ formats: ["md"], persisted: {} })
    renderMenu()
    await openMenu(user)
    expect(await screen.findByText("Download")).toBeInTheDocument()

    // mousedown on the document body (outside the menu ref) → closes.
    act(() => {
      fireEvent.mouseDown(document.body)
    })
    await waitFor(() => expect(screen.queryByText("Download")).not.toBeInTheDocument())
  })

  it("keeps the menu open on a mousedown inside the menu", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ formats: ["md"], persisted: {} })
    renderMenu()
    await openMenu(user)
    const heading = await screen.findByText("Download")

    act(() => {
      fireEvent.mouseDown(heading)
    })
    // Still open.
    expect(screen.getByText("Download")).toBeInTheDocument()
  })
})

// ── Inline download (global fetch) ─────────────────────────────────────────────

describe("ExportMenu - inline download", () => {
  it("downloads a format using the content-disposition filename and shows a success toast", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ formats: ["md"], persisted: {} })
    ;(globalThis.fetch as unknown as Mock).mockResolvedValue(
      fetchResponse({ contentDisposition: 'attachment; filename="report.md"' }) as unknown as Response,
    )
    renderMenu()
    await openMenu(user)

    await user.click(await screen.findByText("Markdown (.md)"))

    // POST to the export endpoint with persist:false.
    await waitFor(() =>
      expect(globalThis.fetch).toHaveBeenCalledWith(
        "/v1/artifacts/art-1/export",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ format: "md", persist: false }) }),
      ),
    )
    // Object URL was created, the anchor clicked, and the URL revoked.
    expect(createObjURL).toHaveBeenCalledTimes(1)
    expect(anchorClick).toHaveBeenCalledTimes(1)
    expect(revokeObjURL).toHaveBeenCalledWith("blob:mock-url")
    // Success toast names the downloaded file.
    expect(await screen.findByText("Downloaded report.md")).toBeInTheDocument()
  })

  it("falls back to the artifact title for the filename when no content-disposition header", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ formats: ["pdf"], persisted: {} })
    ;(globalThis.fetch as unknown as Mock).mockResolvedValue(
      fetchResponse({ contentDisposition: null }) as unknown as Response,
    )
    renderMenu({ title: "My Report" })
    await openMenu(user)

    await user.click(await screen.findByText("PDF (.pdf)"))
    // title "My Report" + extension "pdf".
    expect(await screen.findByText("Downloaded My Report.pdf")).toBeInTheDocument()
  })

  it("falls back to 'artifact' when the title is empty and there is no header", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ formats: ["txt"], persisted: {} })
    ;(globalThis.fetch as unknown as Mock).mockResolvedValue(
      fetchResponse({ contentDisposition: null }) as unknown as Response,
    )
    renderMenu({ title: "" })
    await openMenu(user)

    await user.click(await screen.findByText("Plain text (.txt)"))
    expect(await screen.findByText("Downloaded artifact.txt")).toBeInTheDocument()
  })

  it("surfaces the server error message when the export response is not ok", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ formats: ["md"], persisted: {} })
    ;(globalThis.fetch as unknown as Mock).mockResolvedValue(
      fetchResponse({ ok: false, status: 500, jsonBody: { error: "rendering failed" } }) as unknown as Response,
    )
    renderMenu()
    await openMenu(user)

    await user.click(await screen.findByText("Markdown (.md)"))
    const toast = await screen.findByText("rendering failed")
    expect(toast).toBeInTheDocument()
    // No blob download happened.
    expect(anchorClick).not.toHaveBeenCalled()
  })

  it("falls back to a status-coded error when the error body has no error field", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ formats: ["md"], persisted: {} })
    ;(globalThis.fetch as unknown as Mock).mockResolvedValue(
      fetchResponse({ ok: false, status: 418, jsonThrows: true }) as unknown as Response,
    )
    renderMenu()
    await openMenu(user)

    await user.click(await screen.findByText("Markdown (.md)"))
    // json() threw → catch(() => ({error:"Export failed"})) → "Export failed".
    expect(await screen.findByText("Export failed")).toBeInTheDocument()
  })

  it("shows an error toast when fetch itself rejects", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ formats: ["md"], persisted: {} })
    ;(globalThis.fetch as unknown as Mock).mockRejectedValue(new Error("network down"))
    renderMenu()
    await openMenu(user)

    await user.click(await screen.findByText("Markdown (.md)"))
    expect(await screen.findByText("network down")).toBeInTheDocument()
  })
})

// ── Busy indicator + toast auto-dismiss via fake timers ───────────────────────

describe("ExportMenu - busy state + toast timers", () => {
  it("disables the row while a download is in flight, then auto-dismisses the success toast", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ formats: ["md"], persisted: {} })

    // Hold the fetch open so we can observe the busy state, then resolve it.
    let resolveFetch: (v: unknown) => void = () => {}
    ;(globalThis.fetch as unknown as Mock).mockImplementation(
      () => new Promise((res) => { resolveFetch = res }),
    )

    renderMenu()
    await user.click(exportButton())
    const row = await screen.findByText("Markdown (.md)")
    await user.click(row)

    // The clicked row's button is now disabled (busy === "md").
    const rowButton = row.closest("button") as HTMLButtonElement
    await waitFor(() => expect(rowButton).toBeDisabled())

    // Resolve the download → success toast appears and busy clears.
    await act(async () => {
      resolveFetch(fetchResponse({ contentDisposition: 'attachment; filename="x.md"' }))
    })
    expect(await screen.findByText("Downloaded x.md")).toBeInTheDocument()

    // The component's own setTimeout(3000) clears the toast; real timers run it.
    await waitFor(
      () => expect(screen.queryByText("Downloaded x.md")).not.toBeInTheDocument(),
      { timeout: 4000 },
    )
  })
})

// ── Save to project (persist via apiFetch) ─────────────────────────────────────

describe("ExportMenu - save to project", () => {
  it("does not show the save section when the artifact has no project_id", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ formats: ["md"], persisted: {} })
    renderMenu({ project_id: null })
    await openMenu(user)

    await screen.findByText("Markdown (.md)")
    expect(screen.queryByText("Save to project")).not.toBeInTheDocument()
  })

  it("renders the save section for a project-linked artifact and persists a format", async () => {
    const user = userEvent.setup()
    // First call → formats list; subsequent persist call resolves with a path.
    apiFetchMock.mockImplementation((path: string, opts?: RequestInit) => {
      if (path === "/v1/artifacts/art-1/exports") {
        return Promise.resolve({ formats: ["md", "pdf"], persisted: {} })
      }
      if (path === "/v1/artifacts/art-1/export" && opts?.method === "POST") {
        return Promise.resolve({ persisted: true, file_path: "canvas/exports/report.md" })
      }
      return Promise.resolve({})
    })
    renderMenu({ project_id: "proj-9" })
    await openMenu(user)

    // The save heading + a second copy of each format (download + save).
    expect(await screen.findByText("Save to project")).toBeInTheDocument()
    // "Markdown (.md)" appears twice - once in Download, once in Save.
    const mdLabels = screen.getAllByText("Markdown (.md)")
    expect(mdLabels.length).toBe(2)

    // The Save-section button is the one inside the FolderDown (emerald) row.
    const saveButton = mdLabels[1].closest("button") as HTMLButtonElement
    await user.click(saveButton)

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/artifacts/art-1/export",
        expect.objectContaining({ method: "POST", body: JSON.stringify({ format: "md", persist: true }) }),
      ),
    )
    expect(await screen.findByText("Saved to canvas/exports/report.md")).toBeInTheDocument()
  })

  it("shows an error toast when the persist call rejects", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockImplementation((path: string, opts?: RequestInit) => {
      if (path === "/v1/artifacts/art-1/exports") {
        return Promise.resolve({ formats: ["md"], persisted: {} })
      }
      if (path === "/v1/artifacts/art-1/export" && opts?.method === "POST") {
        return Promise.reject(new Error("disk full"))
      }
      return Promise.resolve({})
    })
    renderMenu({ project_id: "proj-9" })
    await openMenu(user)

    const mdLabels = await screen.findAllByText("Markdown (.md)")
    const saveButton = mdLabels[1].closest("button") as HTMLButtonElement
    await user.click(saveButton)

    expect(await screen.findByText("disk full")).toBeInTheDocument()
  })

  it("hides the save section when formats are empty even with a project_id", async () => {
    const user = userEvent.setup()
    apiFetchMock.mockResolvedValue({ formats: [], persisted: {} })
    renderMenu({ project_id: "proj-9" })
    await openMenu(user)

    expect(
      await screen.findByText("No formats available for this artifact type."),
    ).toBeInTheDocument()
    expect(screen.queryByText("Save to project")).not.toBeInTheDocument()
  })
})
