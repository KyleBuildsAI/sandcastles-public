/**
 * AttachmentTray - coverage for the pre-send attachment row + inline error
 * banner that sits above the chat composer.
 *
 * AttachmentTray is a pure presentational COMPONENT. Its inputs are all props:
 *   - items     : PendingAttachment[]   (each rendered through <PendingBubble/>)
 *   - errors    : FileValidationError[] (rendered into a red banner)
 *   - onRemove / onRetry / onDismissError : callbacks
 *   - projectId : string | null | undefined
 *
 * The only non-prop seams are:
 *   - `apiFetch` from "../../lib/api" (called by saveAllToProject, one POST per
 *     ready file id) - mocked so the "Save to project" flow is deterministic and
 *     does NOT hit the network. The component swallows per-file rejections via
 *     `.catch(() => null)`, so we drive both all-resolve and reject branches.
 *   - `URL.createObjectURL` / `revokeObjectURL` - the REAL child <PendingBubble/>
 *     calls these for image attachments (raw File of an image/* type). Stubbed so
 *     jsdom (which lacks them) doesn't throw.
 *   - `setTimeout` - saveAllToProject flips a "Saved" flag then resets it after
 *     2500ms; driven with fake timers.
 *
 * No react-router, no react-query, no providers needed.
 *
 * The test lives at src/chat/files/__tests__/, so the component is "../
 * AttachmentTray" and lib/api gains one extra "../" → "../../../lib/api".
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { render, screen, waitFor, act, fireEvent } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

// ── apiFetch seam ──────────────────────────────────────────────────────────
vi.mock("../../../lib/api", () => ({
  apiFetch: vi.fn(),
}))

import { apiFetch } from "../../../lib/api"
import { AttachmentTray } from "../AttachmentTray"
import type {
  PendingAttachment,
  UploadedFile,
  FileValidationError,
} from "../types"

const apiFetchMock = apiFetch as unknown as Mock

// ── Fixtures ────────────────────────────────────────────────────────────────

function uploadedFile(over: Partial<UploadedFile> = {}): UploadedFile {
  return {
    id: "file-1",
    conversation_id: "conv-1",
    project_id: null,
    original_filename: "report.pdf",
    mime_type: "application/pdf",
    file_extension: "pdf",
    size_bytes: 12_345,
    storage_path: "/data/report.pdf",
    scope: "chat",
    status: "ready",
    extracted_text_preview: null,
    metadata: {},
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...over,
  }
}

/** A "ready" pending attachment backed by a real uploaded file row. */
function readyItem(over: Partial<PendingAttachment> = {}, file: Partial<UploadedFile> = {}): PendingAttachment {
  return {
    local_id: "local-ready",
    file: uploadedFile(file),
    raw: null,
    status: "ready",
    progress: 100,
    error: null,
    ...over,
  }
}

/** An uploading attachment (no file row yet) backed by a non-image raw File. */
function uploadingItem(over: Partial<PendingAttachment> = {}): PendingAttachment {
  return {
    local_id: "local-uploading",
    file: null,
    raw: new File(["hello world"], "notes.txt", { type: "text/plain" }),
    status: "uploading",
    progress: 40,
    error: null,
    ...over,
  }
}

/** A failed attachment so the retry affordance renders. */
function failedItem(over: Partial<PendingAttachment> = {}): PendingAttachment {
  return {
    local_id: "local-failed",
    file: null,
    raw: new File(["x"], "broken.csv", { type: "text/csv" }),
    status: "failed",
    progress: 0,
    error: "Upload failed",
    ...over,
  }
}

function validationError(over: Partial<FileValidationError> = {}): FileValidationError {
  return { filename: "huge.bin", reason: "Too large (max 25 MB)", ...over }
}

interface TrayProps {
  items: PendingAttachment[]
  errors: FileValidationError[]
  onRemove: (local_id: string) => void
  onRetry: (local_id: string) => void
  onDismissError: () => void
  projectId?: string | null
}

function renderTray(over: Partial<TrayProps> = {}) {
  const props: TrayProps = {
    items: [],
    errors: [],
    onRemove: vi.fn(),
    onRetry: vi.fn(),
    onDismissError: vi.fn(),
    ...over,
  }
  const result = render(<AttachmentTray {...props} />)
  return { ...result, props }
}

// ── Browser-API stubs the real child <PendingBubble/> touches ────────────────

let createObjectURLSpy: Mock
let revokeObjectURLSpy: Mock

beforeEach(() => {
  apiFetchMock.mockReset()
  apiFetchMock.mockResolvedValue({})

  createObjectURLSpy = vi.fn(() => "blob:mock-url")
  revokeObjectURLSpy = vi.fn()
  // jsdom does not implement these; the image branch of PendingBubble needs them.
  Object.defineProperty(URL, "createObjectURL", {
    value: createObjectURLSpy,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(URL, "revokeObjectURL", {
    value: revokeObjectURLSpy,
    configurable: true,
    writable: true,
  })
})

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// ── Empty gate ────────────────────────────────────────────────────────────────

describe("AttachmentTray - empty gate", () => {
  it("renders nothing when there are no items and no errors", () => {
    const { container } = renderTray({ items: [], errors: [] })
    expect(container).toBeEmptyDOMElement()
  })

  it("renders nothing even when a projectId is supplied but the tray is empty", () => {
    const { container } = renderTray({ items: [], errors: [], projectId: "proj-1" })
    expect(container).toBeEmptyDOMElement()
    expect(screen.queryByRole("button", { name: /Save to project/ })).not.toBeInTheDocument()
  })
})

// ── Items rendering ───────────────────────────────────────────────────────────

describe("AttachmentTray - items row", () => {
  it("renders one bubble per item with its filename and remove/retry affordances", () => {
    renderTray({
      items: [
        readyItem({ local_id: "a" }, { original_filename: "report.pdf" }),
        uploadingItem({ local_id: "b" }),
        failedItem({ local_id: "c" }),
      ],
    })

    // Ready file → filename surfaces (appears in both the label and the title).
    expect(screen.getAllByText("report.pdf").length).toBeGreaterThan(0)
    // Uploading file → name from raw + the "Uploading…" status line.
    expect(screen.getAllByText("notes.txt").length).toBeGreaterThan(0)
    expect(screen.getByText("Uploading…")).toBeInTheDocument()
    // Failed file → its error text + a retry button.
    expect(screen.getAllByText("broken.csv").length).toBeGreaterThan(0)
    expect(screen.getByRole("button", { name: "Retry broken.csv" })).toBeInTheDocument()

    // Each item gets a remove button (one per bubble).
    expect(screen.getByRole("button", { name: "Remove report.pdf" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Remove notes.txt" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Remove broken.csv" })).toBeInTheDocument()
  })

  it("fires onRemove with the item's local_id when its remove button is clicked", async () => {
    const user = userEvent.setup()
    const onRemove = vi.fn()
    renderTray({
      items: [readyItem({ local_id: "remove-me" }, { original_filename: "doc.txt" })],
      onRemove,
    })
    await user.click(screen.getByRole("button", { name: "Remove doc.txt" }))
    expect(onRemove).toHaveBeenCalledTimes(1)
    expect(onRemove).toHaveBeenCalledWith("remove-me")
  })

  it("fires onRetry with the item's local_id when a failed item's retry button is clicked", async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    renderTray({
      items: [failedItem({ local_id: "retry-me" })],
      onRetry,
    })
    await user.click(screen.getByRole("button", { name: "Retry broken.csv" }))
    expect(onRetry).toHaveBeenCalledTimes(1)
    expect(onRetry).toHaveBeenCalledWith("retry-me")
  })

  it("renders an image attachment via the object-URL preview branch of the child bubble", () => {
    const imageItem = readyItem(
      {
        local_id: "img",
        raw: new File(["binarydata"], "photo.png", { type: "image/png" }),
      },
      { original_filename: "photo.png", mime_type: "image/png" },
    )
    renderTray({ items: [imageItem] })

    // The child rendered an <img> using the stubbed object URL.
    const img = screen.getByRole("img", { name: "photo.png" }) as HTMLImageElement
    expect(img).toBeInTheDocument()
    expect(img.getAttribute("src")).toBe("blob:mock-url")
    expect(createObjectURLSpy).toHaveBeenCalled()
  })
})

// ── Error banner ──────────────────────────────────────────────────────────────

describe("AttachmentTray - error banner", () => {
  it("renders nothing for the items row but shows the banner when only errors exist", () => {
    renderTray({
      items: [],
      errors: [validationError({ filename: "huge.bin", reason: "Too large (max 25 MB)" })],
    })
    expect(screen.getByText("huge.bin")).toBeInTheDocument()
    // The reason is rendered alongside the filename.
    expect(screen.getByText(/Too large \(max 25 MB\)/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument()
    // No file bubbles → no remove buttons.
    expect(screen.queryByRole("button", { name: /^Remove / })).not.toBeInTheDocument()
  })

  it("renders one row per validation error", () => {
    renderTray({
      items: [],
      errors: [
        validationError({ filename: "a.exe", reason: "Unsupported file type (.exe)" }),
        validationError({ filename: "b.zip", reason: "Unsupported file type (.zip)" }),
      ],
    })
    expect(screen.getByText("a.exe")).toBeInTheDocument()
    expect(screen.getByText("b.zip")).toBeInTheDocument()
    expect(screen.getAllByText(/Unsupported file type/)).toHaveLength(2)
  })

  it("fires onDismissError when the Dismiss button is clicked", async () => {
    const user = userEvent.setup()
    const onDismissError = vi.fn()
    renderTray({ items: [], errors: [validationError()], onDismissError })
    await user.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(onDismissError).toHaveBeenCalledTimes(1)
  })

  it("shows both the items row and the error banner together", () => {
    renderTray({
      items: [readyItem({}, { original_filename: "ok.pdf" })],
      errors: [validationError({ filename: "bad.bin", reason: "File is empty" })],
    })
    expect(screen.getAllByText("ok.pdf").length).toBeGreaterThan(0)
    expect(screen.getByText("bad.bin")).toBeInTheDocument()
    expect(screen.getByText(/File is empty/)).toBeInTheDocument()
  })
})

// ── Save-to-project button (gating) ───────────────────────────────────────────

describe("AttachmentTray - save-to-project gating", () => {
  it("does not render the save button when there is no projectId", () => {
    renderTray({
      items: [readyItem()],
      projectId: null,
    })
    expect(screen.queryByRole("button", { name: /Save to project/ })).not.toBeInTheDocument()
  })

  it("does not render the save button when there are no ready files (only uploading)", () => {
    renderTray({
      items: [uploadingItem()],
      projectId: "proj-1",
    })
    expect(screen.queryByRole("button", { name: /Save to project/ })).not.toBeInTheDocument()
  })

  it("renders the save button only when a projectId and at least one ready file are present", () => {
    renderTray({
      items: [readyItem()],
      projectId: "proj-1",
    })
    const btn = screen.getByRole("button", { name: /Save to project/ })
    expect(btn).toBeInTheDocument()
    expect(btn).toHaveAttribute("title", "Save all attached files to the active project")
  })
})

// ── Save-to-project flow ──────────────────────────────────────────────────────

describe("AttachmentTray - save-to-project flow", () => {
  it("POSTs every ready file id and flips to 'Saved', then resets after the timeout", async () => {
    apiFetchMock.mockResolvedValue({})
    // Capture the component's 2.5s reset callback instead of waiting real time,
    // but DELEGATE every other setTimeout (waitFor's poller etc.) to the real
    // implementation so polling still works.
    const realSetTimeout = globalThis.setTimeout
    let resetCb: (() => void) | undefined
    const timeoutSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((fn: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
        if (ms === 2500) {
          resetCb = fn as () => void
          return 0 as unknown as ReturnType<typeof setTimeout>
        }
        return (realSetTimeout as unknown as (...a: unknown[]) => ReturnType<typeof setTimeout>)(
          fn,
          ms as number,
          ...rest,
        )
      }) as unknown as typeof setTimeout)

    renderTray({
      items: [
        readyItem({ local_id: "a" }, { id: "f-1", original_filename: "one.pdf" }),
        readyItem({ local_id: "b" }, { id: "f-2", original_filename: "two.pdf" }),
        // an uploading item contributes no id → must be excluded from the POSTs.
        uploadingItem({ local_id: "c" }),
      ],
      projectId: "proj-42",
    })

    // fireEvent.click is synchronous and avoids userEvent's internal timers.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Save to project/ }))
    })

    // One POST per READY file id only (the uploading item is excluded).
    expect(apiFetchMock).toHaveBeenCalledTimes(2)
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/projects/proj-42/files/f-1", { method: "POST" })
    expect(apiFetchMock).toHaveBeenCalledWith("/v1/projects/proj-42/files/f-2", { method: "POST" })

    // After the awaited POSTs resolve, the button flips to the "Saved" state.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Saved/ })).toBeInTheDocument(),
    )

    // The reset timer was scheduled for 2.5s; invoke its callback directly.
    expect(timeoutSpy).toHaveBeenCalledWith(expect.any(Function), 2500)
    expect(resetCb).toBeTypeOf("function")
    act(() => resetCb!())

    // Label resets back to "Save to project".
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Save to project/ })).toBeInTheDocument(),
    )
    expect(screen.queryByRole("button", { name: /Saved/ })).not.toBeInTheDocument()
  })

  it("still shows 'Saved' when individual POSTs reject (errors are swallowed)", async () => {
    apiFetchMock.mockRejectedValue(new Error("network down"))

    renderTray({
      items: [readyItem({ local_id: "a" }, { id: "f-9", original_filename: "x.pdf" })],
      projectId: "proj-99",
    })

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Save to project/ }))
    })

    expect(apiFetchMock).toHaveBeenCalledWith("/v1/projects/proj-99/files/f-9", { method: "POST" })
    // The .catch(() => null) means the rejection does not block the success flag.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Saved/ })).toBeInTheDocument(),
    )
  })
})
