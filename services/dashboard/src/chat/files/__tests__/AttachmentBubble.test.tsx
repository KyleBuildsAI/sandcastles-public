/**
 * Coverage for AttachmentBubble - the two single-file card components used by
 * the chat upload tray and by sent messages.
 *
 * Both exports are PURE presentational components. There is no react-router, no
 * react-query, and no api/fetch - every input is a prop. The only browser-API
 * surface is URL.createObjectURL / URL.revokeObjectURL, which PendingBubble uses
 * to build a local <img> preview from the native File before upload completes.
 * jsdom does not ship those by default, so we stub them per-test and assert the
 * create→revoke lifecycle on unmount.
 *
 * The test lives in src/chat/files/__tests__/, so the module under test is
 * "../AttachmentBubble" and its sibling types live at "../types".
 *
 * Branches covered:
 *   PendingBubble
 *     - image + raw File → createObjectURL preview, revoke on unmount
 *     - image + backend file id (no raw) → "/v1/files/:id/serve" preview src
 *     - non-image (f present) → icon + filename + size card
 *     - non-image (raw only, f null) → name/size/mime fallback from raw
 *     - no f, no raw → "file" / 0 bytes / octet-stream defaults
 *     - status uploading / pending → spinner + "Uploading…"
 *     - status ready → check badge
 *     - status failed → AlertCircle, error text, retry button + onRetry
 *     - remove button fires onRemove (both image + card layouts)
 *     - error tooltip via title= on the card
 *     - non-image where isImage stays false because f exists w/ non-image mime
 *       even though raw is an image (?? only falls through on nullish)
 *   MessageAttachmentBubble
 *     - image → anchor wrapping an <img>, both pointing at /serve
 *     - non-image → icon, filename link, mime · size, external-link anchor
 *     - onSaveToProject present → save button + click fires it
 *     - onSaveToProject absent → no save button
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, within, act } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { PendingBubble, MessageAttachmentBubble } from "../AttachmentBubble"
import type { PendingAttachment, UploadedFile } from "../types"

// ── Fixtures ──────────────────────────────────────────────────────────────────

function uploadedFile(over: Partial<UploadedFile> = {}): UploadedFile {
  return {
    id: "file-1",
    conversation_id: null,
    project_id: null,
    original_filename: "report.pdf",
    mime_type: "application/pdf",
    file_extension: "pdf",
    size_bytes: 2048,
    storage_path: "/store/report.pdf",
    scope: "chat",
    status: "ready",
    extracted_text_preview: null,
    metadata: {},
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...over,
  }
}

function pending(over: Partial<PendingAttachment> = {}): PendingAttachment {
  return {
    local_id: "local-1",
    file: null,
    raw: null,
    status: "pending",
    progress: 0,
    error: null,
    ...over,
  }
}

/** Build a native File whose reported type / size we control. jsdom's File
 *  takes the byte content from the parts array, so we pad to a target size. */
function makeFile(
  name: string,
  type: string,
  size = 16,
): File {
  const body = new Array(size).fill("a").join("")
  return new File([body], name, { type })
}

// ── createObjectURL / revokeObjectURL stubs ───────────────────────────────────

let createSpy: ReturnType<typeof vi.fn>
let revokeSpy: ReturnType<typeof vi.fn>
const noop = () => {}
// jsdom ships neither of these as own functions, so the captured "original" may
// be undefined. Restore to a safe no-op rather than undefined: React flushes the
// previous tree's cleanup effects (which call revokeObjectURL) lazily, sometimes
// after this afterEach has already run, so the slot must stay callable.
const origCreate = (URL.createObjectURL ?? noop) as typeof URL.createObjectURL
const origRevoke = (URL.revokeObjectURL ?? noop) as typeof URL.revokeObjectURL

beforeEach(() => {
  createSpy = vi.fn(() => "blob:mock-url")
  revokeSpy = vi.fn()
  URL.createObjectURL = createSpy as unknown as typeof URL.createObjectURL
  URL.revokeObjectURL = revokeSpy as unknown as typeof URL.revokeObjectURL
})

afterEach(() => {
  URL.createObjectURL = origCreate
  URL.revokeObjectURL = origRevoke
  vi.restoreAllMocks()
})

// ── PendingBubble - image preview from a raw File ──────────────────────────────

describe("PendingBubble - image preview from raw File", () => {
  it("builds an object-URL preview, shows the name overlay, and revokes on unmount", () => {
    const raw = makeFile("photo.png", "image/png")
    const onRemove = vi.fn()
    const onRetry = vi.fn()
    const { unmount } = render(
      <PendingBubble item={pending({ raw, status: "ready" })} onRemove={onRemove} onRetry={onRetry} />,
    )

    expect(createSpy).toHaveBeenCalledWith(raw)
    const img = screen.getByRole("img", { name: "photo.png" }) as HTMLImageElement
    expect(img).toHaveAttribute("src", "blob:mock-url")
    // The truncated name overlay uses the same filename.
    expect(screen.getByText("photo.png", { selector: "div" })).toBeInTheDocument()

    unmount()
    expect(revokeSpy).toHaveBeenCalledWith("blob:mock-url")
  })

  it("shows a ready check badge on the image when status is ready", () => {
    const raw = makeFile("ok.jpg", "image/jpeg")
    render(<PendingBubble item={pending({ raw, status: "ready" })} onRemove={vi.fn()} onRetry={vi.fn()} />)
    // The emerald ready dot wraps a Check svg; no uploading overlay spinner.
    expect(document.querySelector(".bg-emerald-500")).toBeInTheDocument()
    expect(document.querySelector(".animate-spin")).toBeNull()
  })

  it("shows an uploading spinner overlay while status is uploading", () => {
    const raw = makeFile("up.png", "image/png")
    render(<PendingBubble item={pending({ raw, status: "uploading" })} onRemove={vi.fn()} onRetry={vi.fn()} />)
    expect(document.querySelector(".animate-spin")).toBeInTheDocument()
    expect(document.querySelector(".bg-emerald-500")).toBeNull()
  })

  it("shows the failed overlay and red border for a failed image upload", () => {
    const raw = makeFile("bad.png", "image/png")
    render(<PendingBubble item={pending({ raw, status: "failed", error: "boom" })} onRemove={vi.fn()} onRetry={vi.fn()} />)
    const img = screen.getByRole("img", { name: "bad.png" })
    expect(img.className).toContain("border-red-500/60")
    // The failed overlay holds an AlertCircle icon.
    expect(document.querySelector(".bg-red-950\\/60")).toBeInTheDocument()
  })

  it("fires onRemove from the image card's remove button", async () => {
    const user = userEvent.setup()
    const onRemove = vi.fn()
    const raw = makeFile("pic.png", "image/png")
    render(<PendingBubble item={pending({ raw, status: "ready" })} onRemove={onRemove} onRetry={vi.fn()} />)
    await user.click(screen.getByRole("button", { name: "Remove pic.png" }))
    expect(onRemove).toHaveBeenCalledTimes(1)
  })
})

// ── PendingBubble - image preview from a backend file id ───────────────────────

describe("PendingBubble - image preview from backend file id", () => {
  it("serves the preview from /v1/files/:id/serve when there is no raw File", () => {
    const file = uploadedFile({
      id: "img-9",
      original_filename: "remote.png",
      mime_type: "image/png",
      size_bytes: 4096,
      status: "ready",
    })
    render(
      <PendingBubble item={pending({ file, raw: null, status: "ready" })} onRemove={vi.fn()} onRetry={vi.fn()} />,
    )
    const img = screen.getByRole("img", { name: "remote.png" })
    expect(img).toHaveAttribute("src", "/v1/files/img-9/serve")
    // No object URL is created when there is no raw File.
    expect(createSpy).not.toHaveBeenCalled()
  })

  it("renders no <img> for an image-typed file that has neither raw nor an id-derived url", () => {
    // isImage is true (mime image/*) but raw is null and f.id is empty → the
    // effect sets no previewUrl, so the card (non-image) layout is used.
    const file = uploadedFile({ id: "", mime_type: "image/png", original_filename: "noid.png" })
    render(
      <PendingBubble item={pending({ file, raw: null, status: "ready" })} onRemove={vi.fn()} onRetry={vi.fn()} />,
    )
    expect(screen.queryByRole("img")).not.toBeInTheDocument()
    // Falls through to the filename card.
    expect(screen.getByText("noid.png")).toBeInTheDocument()
  })
})

// ── PendingBubble - non-image card layout ──────────────────────────────────────

describe("PendingBubble - non-image card", () => {
  it("renders icon + filename + formatted size from the backend file", () => {
    const file = uploadedFile({ original_filename: "spec.pdf", mime_type: "application/pdf", size_bytes: 2048, status: "ready" })
    render(<PendingBubble item={pending({ file, status: "ready" })} onRemove={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByText("spec.pdf")).toBeInTheDocument()
    // formatBytes(2048) → "2.0 KB".
    expect(screen.getByText("2.0 KB")).toBeInTheDocument()
  })

  it("falls back to the raw File's name/size/mime when there is no backend file", () => {
    const raw = makeFile("notes.txt", "text/plain", 512)
    render(<PendingBubble item={pending({ raw, file: null, status: "ready" })} onRemove={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByText("notes.txt")).toBeInTheDocument()
    // formatBytes(512) → "512 B".
    expect(screen.getByText("512 B")).toBeInTheDocument()
  })

  it("uses the 'file' / 0 B / octet-stream defaults when both file and raw are absent", () => {
    render(<PendingBubble item={pending({ file: null, raw: null, status: "ready" })} onRemove={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByText("file")).toBeInTheDocument()
    expect(screen.getByText("0 B")).toBeInTheDocument()
  })

  it("shows the uploading spinner + 'Uploading…' label for an in-flight upload", () => {
    const raw = makeFile("doc.pdf", "application/pdf", 1024)
    render(<PendingBubble item={pending({ raw, status: "uploading" })} onRemove={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByText("Uploading…")).toBeInTheDocument()
    expect(document.querySelector(".animate-spin")).toBeInTheDocument()
  })

  it("shows the pending spinner + 'Uploading…' label for a queued upload", () => {
    const raw = makeFile("queued.pdf", "application/pdf", 1024)
    render(<PendingBubble item={pending({ raw, status: "pending" })} onRemove={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByText("Uploading…")).toBeInTheDocument()
  })

  it("shows a ready check + the size for a completed non-image upload", () => {
    const file = uploadedFile({ original_filename: "done.csv", mime_type: "text/csv", size_bytes: 100, status: "ready" })
    render(<PendingBubble item={pending({ file, status: "ready" })} onRemove={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByText("100 B")).toBeInTheDocument()
    // A Check icon is present in the status line for ready.
    expect(document.querySelector(".text-emerald-400")).toBeInTheDocument()
  })

  it("renders the error text, retry button, and fires onRetry on a failed upload", async () => {
    const user = userEvent.setup()
    const onRetry = vi.fn()
    const onRemove = vi.fn()
    const raw = makeFile("fail.pdf", "application/pdf", 1024)
    render(
      <PendingBubble
        item={pending({ raw, status: "failed", error: "network down" })}
        onRemove={onRemove}
        onRetry={onRetry}
      />,
    )
    // The error message renders instead of the size, and as the outer card
    // tooltip. The outer card carries the failed red border; the inner name div
    // also has a title= (the filename), so target the bordered card explicitly.
    expect(screen.getByText("network down")).toBeInTheDocument()
    const card = document.querySelector(".border-red-500\\/40") as HTMLElement
    expect(card).toHaveAttribute("title", "network down")

    await user.click(screen.getByRole("button", { name: "Retry fail.pdf" }))
    expect(onRetry).toHaveBeenCalledTimes(1)

    await user.click(screen.getByRole("button", { name: "Remove fail.pdf" }))
    expect(onRemove).toHaveBeenCalledTimes(1)
  })

  it("uses the generic 'Failed' label when a failed upload has no error string", () => {
    const raw = makeFile("oops.pdf", "application/pdf", 1024)
    render(<PendingBubble item={pending({ raw, status: "failed", error: null })} onRemove={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.getByText("Failed")).toBeInTheDocument()
    // No error string → the outer card title falls back to the filename.
    const card = document.querySelector(".border-red-500\\/40") as HTMLElement
    expect(card).toHaveAttribute("title", "oops.pdf")
  })

  it("keeps the card layout (no img) when f has a non-image mime even if raw is an image", () => {
    // f is present with a NON-image mime → isImage stays false because ?? only
    // falls through on nullish, not on a literal `false`. The image raw is
    // never consulted for the isImage decision.
    const file = uploadedFile({ original_filename: "label.pdf", mime_type: "application/pdf" })
    const raw = makeFile("label.pdf", "image/png")
    render(<PendingBubble item={pending({ file, raw, status: "ready" })} onRemove={vi.fn()} onRetry={vi.fn()} />)
    expect(screen.queryByRole("img")).not.toBeInTheDocument()
    expect(screen.getByText("label.pdf")).toBeInTheDocument()
    // The image preview effect early-returns, so no object URL is built.
    expect(createSpy).not.toHaveBeenCalled()
  })
})

// ── MessageAttachmentBubble - image flavor ─────────────────────────────────────

describe("MessageAttachmentBubble - image", () => {
  it("wraps an <img> in an anchor, both pointing at the serve endpoint", () => {
    render(
      <MessageAttachmentBubble
        file={{ id: "m-1", original_filename: "shot.png", mime_type: "image/png", size_bytes: 9001 }}
      />,
    )
    const link = screen.getByRole("link")
    expect(link).toHaveAttribute("href", "/v1/files/m-1/serve")
    expect(link).toHaveAttribute("target", "_blank")
    const img = within(link).getByRole("img", { name: "shot.png" })
    expect(img).toHaveAttribute("src", "/v1/files/m-1/serve")
    expect(img).toHaveAttribute("title", "shot.png")
  })

  it("does not render a save-to-project button in the image flavor", () => {
    render(
      <MessageAttachmentBubble
        file={{ id: "m-2", original_filename: "x.jpg", mime_type: "image/jpeg", size_bytes: 10 }}
        onSaveToProject={vi.fn()}
      />,
    )
    // Image flavor returns early; no save button rendered.
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })
})

// ── MessageAttachmentBubble - non-image flavor ─────────────────────────────────

describe("MessageAttachmentBubble - non-image", () => {
  it("renders the filename link, the mime·size meta, and the external-link anchor", () => {
    render(
      <MessageAttachmentBubble
        file={{ id: "m-3", original_filename: "data.json", mime_type: "application/json", size_bytes: 1024 }}
      />,
    )
    // Filename link → serve URL.
    const nameLink = screen.getByRole("link", { name: "data.json" })
    expect(nameLink).toHaveAttribute("href", "/v1/files/m-3/serve")
    // Meta row: "application/json · 1.0 KB".
    expect(screen.getByText(/application\/json/)).toHaveTextContent("application/json · 1.0 KB")
    // There are multiple serve anchors (filename + open-in-browser); the
    // open-in-browser one carries the title.
    const openLink = screen.getByTitle("Open in browser")
    expect(openLink).toHaveAttribute("href", "/v1/files/m-3/serve")
  })

  it("renders a save-to-project button and fires onSaveToProject on click", async () => {
    const user = userEvent.setup()
    const onSave = vi.fn()
    render(
      <MessageAttachmentBubble
        file={{ id: "m-4", original_filename: "notes.md", mime_type: "text/markdown", size_bytes: 64 }}
        onSaveToProject={onSave}
      />,
    )
    const saveBtn = screen.getByRole("button", { name: "Save to project" })
    await user.click(saveBtn)
    expect(onSave).toHaveBeenCalledTimes(1)
  })

  it("omits the save button when onSaveToProject is not provided", () => {
    render(
      <MessageAttachmentBubble
        file={{ id: "m-5", original_filename: "plain.txt", mime_type: "text/plain", size_bytes: 5 }}
      />,
    )
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
  })
})

// ── Effect re-run on prop change (image source switch) ─────────────────────────

describe("PendingBubble - preview effect re-runs on source change", () => {
  it("revokes the old object URL and creates a new one when raw changes", () => {
    const rawA = makeFile("a.png", "image/png")
    const rawB = makeFile("b.png", "image/png")
    const { rerender } = render(
      <PendingBubble item={pending({ raw: rawA, status: "ready" })} onRemove={vi.fn()} onRetry={vi.fn()} />,
    )
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(createSpy).toHaveBeenLastCalledWith(rawA)

    act(() => {
      rerender(
        <PendingBubble item={pending({ raw: rawB, status: "ready" })} onRemove={vi.fn()} onRetry={vi.fn()} />,
      )
    })
    // Cleanup of the first effect revokes the prior URL; the new run creates one.
    expect(revokeSpy).toHaveBeenCalledWith("blob:mock-url")
    expect(createSpy).toHaveBeenCalledTimes(2)
    expect(createSpy).toHaveBeenLastCalledWith(rawB)
  })
})
