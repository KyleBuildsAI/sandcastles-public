/**
 * Coverage for ProjectFilesPanel - the compact list of files attached to a
 * project rendered inline in the chat sidebar / project tab.
 *
 * The component is a react-query COMPONENT. Its only seam is `apiFetch` from
 * `../../lib/api`: a single useQuery (["project-files", projectId]) reads
 * GET /v1/projects/:id/files, and two row actions issue DELETEs -
 * removeFromProject → DELETE /v1/projects/:id/files/:fid (demote) and
 * hardDelete → DELETE /v1/files/:fid (after a window.confirm gate). Both
 * actions invalidate the query, which the mocked queryClient lets us assert.
 *
 * The test lives in src/chat/files/__tests__/, so the module under test is
 * "../ProjectFilesPanel", its sibling types live at "../types", and the lib
 * gains one extra "../" → "../../../lib/api".
 *
 * Branch surface exercised:
 *   - isLoading → "Loading project files…" spinner branch.
 *   - error → "Failed to load: <message>" branch.
 *   - empty files (data.files === []) → "No files in this project yet" copy.
 *   - data.files undefined (?? [] fallback) → also empty copy.
 *   - populated list → one <li> per file with icon colour (iconForMime),
 *     filename + title, mime · formatBytes · status meta, and the /serve
 *     open anchor href/target/rel.
 *   - size_bytes typeof "number" branch vs the parseInt(String(...)) branch
 *     when size_bytes arrives as a string.
 *   - removeFromProject → DELETE the project-scoped path + invalidateQueries.
 *   - hardDelete confirm() === true → DELETE /v1/files/:id + invalidate.
 *   - hardDelete confirm() === false → no apiFetch, no invalidate (early
 *     return guard).
 *   - enabled: !!projectId → empty projectId never fires the query.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, within, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"

// ── apiFetch seam ─────────────────────────────────────────────────────────────
vi.mock("../../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../../lib/api"
import { ProjectFilesPanel } from "../ProjectFilesPanel"
import type { UploadedFile } from "../types"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ──────────────────────────────────────────────────────────────────

function uploadedFile(over: Partial<UploadedFile> = {}): UploadedFile {
  return {
    id: "file-1",
    conversation_id: null,
    project_id: "proj-1",
    original_filename: "report.pdf",
    mime_type: "application/pdf",
    file_extension: "pdf",
    size_bytes: 2048,
    storage_path: "/store/report.pdf",
    scope: "project",
    status: "ready",
    extracted_text_preview: null,
    metadata: {},
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...over,
  }
}

interface WireOpts {
  /** files returned by the list query; default []. */
  files?: UploadedFile[]
  /** never-resolving list query → exercise the isLoading branch. */
  loading?: boolean
  /** reject the list query → exercise the error branch. */
  error?: Error
  /** return a payload with no `files` key → exercise the ?? [] fallback. */
  noFilesKey?: boolean
  /** capture of every mutation call for assertions. */
  onDelete?: (path: string, method: string | undefined) => void
}

/** Route apiFetch by path + method so the list read and the two DELETEs are
 *  independently observable. */
function wireApi(opts: WireOpts = {}) {
  apiFetchMock.mockImplementation((path: string, options?: { method?: string }) => {
    const method = options?.method
    // The list read is a plain GET (no method).
    if (/^\/v1\/projects\/[^/]+\/files$/.test(path) && !method) {
      if (opts.loading) return new Promise(() => {})
      if (opts.error) return Promise.reject(opts.error)
      if (opts.noFilesKey) return Promise.resolve({})
      return Promise.resolve({ files: opts.files ?? [] })
    }
    // Any DELETE (remove-from-project or hard-delete) resolves empty.
    if (method === "DELETE") {
      opts.onDelete?.(path, method)
      return Promise.resolve(undefined)
    }
    return Promise.resolve(undefined)
  })
}

// ── Harness ───────────────────────────────────────────────────────────────────

function makeClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0, refetchInterval: false },
      mutations: { retry: false },
    },
  })
}

function renderPanel(projectId = "proj-1") {
  const client = makeClient()
  const invalidateSpy = vi.spyOn(client, "invalidateQueries")
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  const result = render(<ProjectFilesPanel projectId={projectId} />, { wrapper })
  return { ...result, client, invalidateSpy }
}

/** Grab the <li> row whose visible filename matches. */
function rowFor(filename: string): HTMLElement {
  const label = screen.getByText(filename)
  const li = label.closest("li")
  if (!li) throw new Error(`no row for ${filename}`)
  return li
}

beforeEach(() => {
  apiFetchMock.mockReset()
  wireApi()
})

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

// ── Loading / error / empty gates ─────────────────────────────────────────────

describe("ProjectFilesPanel - query states", () => {
  it("shows the loading spinner copy while the list query is in flight", async () => {
    wireApi({ loading: true })
    renderPanel()
    expect(await screen.findByText(/Loading project files…/)).toBeInTheDocument()
  })

  it("surfaces the error message when the list query rejects", async () => {
    wireApi({ error: new Error("boom from server") })
    renderPanel()
    expect(await screen.findByText("Failed to load: boom from server")).toBeInTheDocument()
  })

  it("renders the empty-state copy when the project has no files", async () => {
    wireApi({ files: [] })
    renderPanel()
    expect(
      await screen.findByText(/No files in this project yet\./),
    ).toBeInTheDocument()
    // The inline call-out span is present.
    expect(screen.getByText("Save to project")).toBeInTheDocument()
  })

  it("treats a payload with no `files` key as empty via the ?? [] fallback", async () => {
    wireApi({ noFilesKey: true })
    renderPanel()
    expect(await screen.findByText(/No files in this project yet\./)).toBeInTheDocument()
  })

  it("never fires the query when projectId is empty (enabled gate)", async () => {
    wireApi({ files: [uploadedFile()] })
    renderPanel("")
    // enabled:!!projectId is false → no list fetch, query stays disabled. The
    // disabled query is not "loading" in v5 (status idle/pending but fetchStatus
    // idle), so the loading branch does NOT render and no GET is issued.
    await waitFor(() => {
      expect(apiFetchMock).not.toHaveBeenCalled()
    })
    expect(screen.queryByText(/Loading project files…/)).not.toBeInTheDocument()
  })
})

// ── Populated list rendering ──────────────────────────────────────────────────

describe("ProjectFilesPanel - populated list", () => {
  it("renders a row per file with filename, meta line, and the /serve open link", async () => {
    wireApi({
      files: [
        uploadedFile({
          id: "f1",
          original_filename: "spec.pdf",
          mime_type: "application/pdf",
          size_bytes: 2048,
          status: "ready",
        }),
        uploadedFile({
          id: "f2",
          original_filename: "diagram.png",
          mime_type: "image/png",
          size_bytes: 512,
          status: "processing",
        }),
      ],
    })
    renderPanel()

    const pdfRow = within(await waitFor(() => rowFor("spec.pdf")))
    // filename carries a title attribute for truncation tooltips.
    expect(pdfRow.getByText("spec.pdf")).toHaveAttribute("title", "spec.pdf")
    // meta line: mime · formatBytes(2048) "2.0 KB" · status.
    expect(pdfRow.getByText(/application\/pdf/)).toBeInTheDocument()
    expect(pdfRow.getByText(/2\.0 KB/)).toBeInTheDocument()
    expect(pdfRow.getByText(/ready/)).toBeInTheDocument()
    // open anchor → /v1/files/:id/serve in a new tab.
    const open = pdfRow.getByRole("link", { name: "Open" })
    expect(open).toHaveAttribute("href", "/v1/files/f1/serve")
    expect(open).toHaveAttribute("target", "_blank")
    expect(open).toHaveAttribute("rel", "noopener noreferrer")

    const pngRow = within(rowFor("diagram.png"))
    // 512 bytes → "512 B" (sub-KB branch of formatBytes).
    expect(pngRow.getByText(/512 B/)).toBeInTheDocument()
    expect(pngRow.getByText(/processing/)).toBeInTheDocument()
    expect(pngRow.getByRole("link", { name: "Open" })).toHaveAttribute(
      "href",
      "/v1/files/f2/serve",
    )
  })

  it("formats a string size_bytes via the parseInt(String(...)) branch", async () => {
    wireApi({
      files: [
        uploadedFile({
          id: "fstr",
          original_filename: "huge.bin",
          mime_type: "application/octet-stream",
          // arrives as a string off the wire → forces the parseInt branch.
          size_bytes: "1048576" as unknown as number,
          status: "uploaded",
        }),
      ],
    })
    renderPanel()
    const row = within(await waitFor(() => rowFor("huge.bin")))
    // parseInt("1048576") = 1048576 → formatBytes → "1.0 MB".
    expect(row.getByText(/1\.0 MB/)).toBeInTheDocument()
  })
})

// ── Remove-from-project action ────────────────────────────────────────────────

describe("ProjectFilesPanel - remove from project", () => {
  it("DELETEs the project-scoped path and invalidates the list", async () => {
    const user = userEvent.setup()
    const deletes: Array<{ path: string; method?: string }> = []
    wireApi({
      files: [uploadedFile({ id: "f9", original_filename: "keepme.txt" })],
      onDelete: (path, method) => deletes.push({ path, method }),
    })
    const { invalidateSpy } = renderPanel("proj-1")

    const row = within(await waitFor(() => rowFor("keepme.txt")))
    await user.click(row.getByRole("button", { name: "Remove from project (keeps file)" }))

    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith(
        "/v1/projects/proj-1/files/f9",
        { method: "DELETE" },
      ),
    )
    expect(deletes).toContainEqual({ path: "/v1/projects/proj-1/files/f9", method: "DELETE" })
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["project-files", "proj-1"] }),
    )
  })
})

// ── Hard-delete action (confirm gate) ─────────────────────────────────────────

describe("ProjectFilesPanel - hard delete", () => {
  it("DELETEs /v1/files/:id and invalidates when confirm() is accepted", async () => {
    const user = userEvent.setup()
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true)
    wireApi({ files: [uploadedFile({ id: "f7", original_filename: "trash.log" })] })
    const { invalidateSpy } = renderPanel("proj-1")

    const row = within(await waitFor(() => rowFor("trash.log")))
    await user.click(row.getByRole("button", { name: "Delete file permanently" }))

    expect(confirmSpy).toHaveBeenCalledWith(
      "Permanently delete this file? This cannot be undone.",
    )
    await waitFor(() =>
      expect(apiFetchMock).toHaveBeenCalledWith("/v1/files/f7", { method: "DELETE" }),
    )
    await waitFor(() =>
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ["project-files", "proj-1"] }),
    )
  })

  it("does nothing when confirm() is declined (early-return guard)", async () => {
    const user = userEvent.setup()
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false)
    wireApi({ files: [uploadedFile({ id: "f8", original_filename: "precious.dat" })] })
    const { invalidateSpy } = renderPanel("proj-1")

    const row = within(await waitFor(() => rowFor("precious.dat")))
    // Snapshot the call count after the initial list GET so we can prove no
    // additional DELETE fires.
    const callsBefore = apiFetchMock.mock.calls.length
    await user.click(row.getByRole("button", { name: "Delete file permanently" }))

    expect(confirmSpy).toHaveBeenCalledTimes(1)
    // No /v1/files DELETE was issued.
    expect(
      apiFetchMock.mock.calls.some(
        ([p, o]) => p === "/v1/files/f8" && (o as { method?: string } | undefined)?.method === "DELETE",
      ),
    ).toBe(false)
    expect(apiFetchMock.mock.calls.length).toBe(callsBefore)
    expect(invalidateSpy).not.toHaveBeenCalled()
  })
})
