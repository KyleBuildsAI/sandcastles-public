/**
 * Coverage for useFileUploads - the composer-side hook that tracks pending /
 * uploading / ready / failed attachments and auto-uploads each added file via a
 * raw POST to /v1/files/upload.
 *
 * This is a pure logic HOOK: no react-router, no react-query, no api/fetch
 * module seam. Its only collaborators are
 *   - the sibling `./types` (real `validateFiles`; pulled in as-is), and
 *   - the global `fetch` (raw upload + DELETE on remove).
 * So we render it with `renderHook` and drive every state transition through
 * `act`, mocking `globalThis.fetch` and routing responses by URL + method.
 *
 * The test lives at src/chat/files/__tests__/, so the hook is "../useFileUploads"
 * and the shared types are "../types".
 *
 * Branch surface exercised:
 *   - addFiles: validation errors → onError; all-rejected → early return (no
 *     fetch); success → status ready + progress 100 + file id; !r.ok with a JSON
 *     `error` body; !r.ok where r.json() rejects → `HTTP ${status}` fallback;
 *     fetch throws (network) → failed with the Error message; non-Error throw →
 *     String(err); header assembly with/without conversationId + projectId.
 *   - guessMime: real file.type kept; "application/octet-stream" overridden via
 *     extension map; extensionless → octet-stream; unknown ext → octet-stream;
 *     known ext (.md) → mapped mime.
 *   - remove: uploaded file → DELETE issued; un-uploaded → no DELETE; DELETE
 *     rejection swallowed.
 *   - retry: with raw → removes + re-adds (re-uploads); without raw → no-op.
 *   - clear: empties the tray.
 *   - derived: readyIds (ready only), allReady (empty / mixed / all-ready),
 *     hasFailures.
 *
 * Vitest + @testing-library/react in jsdom (see vitest.config.ts).
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest"
import { renderHook, act, waitFor } from "@testing-library/react"
import { useFileUploads, type UseFileUploadsOpts } from "../useFileUploads"
import {
  MAX_FILE_BYTES,
  type UploadedFile,
  type FileValidationError,
} from "../types"

// ── Fixtures ──────────────────────────────────────────────────────────────────

/** Build a real File with non-empty bytes so validateFiles accepts it and
 *  raw.arrayBuffer() resolves. */
function makeFile(
  name: string,
  opts: { type?: string; size?: number } = {},
): File {
  const size = opts.size ?? 8
  const bytes = new Uint8Array(size).fill(65) // "A"
  return new File([bytes], name, opts.type !== undefined ? { type: opts.type } : {})
}

let idCounter = 0
function uploadedFile(over: Partial<UploadedFile> = {}): UploadedFile {
  idCounter += 1
  return {
    id: `file-${idCounter}`,
    conversation_id: "conv-1",
    project_id: null,
    original_filename: "a.txt",
    mime_type: "text/plain",
    file_extension: "txt",
    size_bytes: 8,
    storage_path: "/store/a.txt",
    scope: "chat",
    status: "ready",
    extracted_text_preview: null,
    metadata: {},
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    ...over,
  }
}

// ── fetch seam ────────────────────────────────────────────────────────────────

type FetchHandler = (url: string, init: RequestInit) => unknown

let fetchMock: Mock

/**
 * Route fetch by URL + method. `upload` drives POST /v1/files/upload responses;
 * `del` drives DELETE /v1/files/:id. Each may be a value (wrapped in a resolved
 * Response-ish object) or a function for full control.
 */
function wireFetch(opts: {
  upload?: FetchHandler
  del?: FetchHandler
} = {}) {
  fetchMock.mockImplementation((url: string, init: RequestInit = {}) => {
    const method = (init.method ?? "GET").toUpperCase()
    if (url === "/v1/files/upload" && method === "POST") {
      if (opts.upload) return opts.upload(url, init)
      // Default: succeed with a fresh uploaded file row.
      return Promise.resolve(okJson({ file: uploadedFile() }))
    }
    if (url.startsWith("/v1/files/") && method === "DELETE") {
      if (opts.del) return opts.del(url, init)
      return Promise.resolve(okJson({ ok: true }))
    }
    throw new Error(`unrouted fetch: ${method} ${url}`)
  })
}

/** A minimal ok Response stand-in with a resolving json(). */
function okJson(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
  }
}

/** A non-ok Response stand-in; json() resolves to `body` unless jsonRejects. */
function errResponse(status: number, body: unknown, jsonRejects = false) {
  return {
    ok: false,
    status,
    json: () =>
      jsonRejects
        ? Promise.reject(new Error("bad json"))
        : Promise.resolve(body),
  }
}

// ── Harness ───────────────────────────────────────────────────────────────────

function renderUploads(over: Partial<UseFileUploadsOpts> = {}) {
  const onError = vi.fn<(errors: FileValidationError[]) => void>()
  const opts: UseFileUploadsOpts = {
    conversationId: "conv-1",
    projectId: null,
    onError,
    ...over,
  }
  const utils = renderHook((props: UseFileUploadsOpts) => useFileUploads(props), {
    initialProps: opts,
  })
  return { ...utils, onError }
}

beforeEach(() => {
  idCounter = 0
  fetchMock = vi.fn()
  globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch
  wireFetch()
})

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

// ── addFiles: validation ──────────────────────────────────────────────────────

describe("useFileUploads - addFiles validation", () => {
  it("forwards validation errors to onError and uploads only the valid files", async () => {
    const { result, onError } = renderUploads()

    const good = makeFile("notes.md", { type: "" })
    const empty = makeFile("empty.txt", { size: 0 }) // size 0 → "File is empty"
    const tooBig = makeFile("huge.txt", { size: 0 }) // we'll fake size below
    Object.defineProperty(tooBig, "size", { value: MAX_FILE_BYTES + 1 })
    const badExt = makeFile("evil.exe", { type: "application/x-msdownload" })

    await act(async () => {
      result.current.addFiles([good, empty, tooBig, badExt])
    })

    expect(onError).toHaveBeenCalledTimes(1)
    const errors = onError.mock.calls[0][0]
    const reasons = errors.map((e) => e.reason)
    expect(reasons).toContain("File is empty")
    expect(reasons.some((r) => r.startsWith("Too large"))).toBe(true)
    expect(reasons.some((r) => r.startsWith("Unsupported file type"))).toBe(true)

    // Only the one valid file made it into the tray + got uploaded.
    await waitFor(() => expect(result.current.items).toHaveLength(1))
    expect(result.current.items[0].raw?.name).toBe("notes.md")
    const uploadCalls = fetchMock.mock.calls.filter((c) => c[0] === "/v1/files/upload")
    expect(uploadCalls).toHaveLength(1)
  })

  it("returns early (no tray entry, no fetch) when every file is rejected", async () => {
    const { result, onError } = renderUploads()
    const empty = makeFile("empty.txt", { size: 0 })

    await act(async () => {
      result.current.addFiles([empty])
    })

    expect(onError).toHaveBeenCalledTimes(1)
    expect(result.current.items).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("does not invoke onError when every file is valid", async () => {
    const { result, onError } = renderUploads()
    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })
    expect(onError).not.toHaveBeenCalled()
    await waitFor(() => expect(result.current.items[0].status).toBe("ready"))
  })
})

// ── addFiles: upload success path + headers ───────────────────────────────────

describe("useFileUploads - upload success", () => {
  it("transitions a file to ready with progress 100 and the returned file row", async () => {
    const row = uploadedFile({ id: "f-success", original_filename: "a.txt" })
    wireFetch({ upload: () => Promise.resolve(okJson({ file: row })) })
    const { result } = renderUploads()

    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })

    await waitFor(() => expect(result.current.items[0].status).toBe("ready"))
    const item = result.current.items[0]
    expect(item.progress).toBe(100)
    expect(item.error).toBeNull()
    expect(item.file?.id).toBe("f-success")
    expect(result.current.readyIds).toEqual(["f-success"])
    expect(result.current.allReady).toBe(true)
    expect(result.current.hasFailures).toBe(false)
  })

  it("sends X-Conversation-Id and X-Project-Id headers when both ids are present", async () => {
    const captured: RequestInit[] = []
    wireFetch({
      upload: (_url, init) => {
        captured.push(init)
        return Promise.resolve(okJson({ file: uploadedFile() }))
      },
    })
    const { result } = renderUploads({ conversationId: "conv-9", projectId: "proj-7" })

    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })
    await waitFor(() => expect(result.current.items[0].status).toBe("ready"))

    const headers = captured[0].headers as Record<string, string>
    expect(headers["X-Filename"]).toBe("a.txt")
    expect(headers["X-Conversation-Id"]).toBe("conv-9")
    expect(headers["X-Project-Id"]).toBe("proj-7")
    expect(headers["Content-Type"]).toBe("text/plain")
    expect(captured[0].method).toBe("POST")
    expect(captured[0].credentials).toBe("include")
  })

  it("omits the conversation/project headers when both ids are null", async () => {
    const captured: RequestInit[] = []
    wireFetch({
      upload: (_url, init) => {
        captured.push(init)
        return Promise.resolve(okJson({ file: uploadedFile() }))
      },
    })
    const { result } = renderUploads({ conversationId: null, projectId: null })

    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })
    await waitFor(() => expect(result.current.items[0].status).toBe("ready"))

    const headers = captured[0].headers as Record<string, string>
    expect(headers["X-Conversation-Id"]).toBeUndefined()
    expect(headers["X-Project-Id"]).toBeUndefined()
  })
})

// ── addFiles: guessMime branches via the Content-Type header ───────────────────

describe("useFileUploads - guessMime", () => {
  async function contentTypeFor(name: string, type: string): Promise<string> {
    const captured: RequestInit[] = []
    wireFetch({
      upload: (_url, init) => {
        captured.push(init)
        return Promise.resolve(okJson({ file: uploadedFile() }))
      },
    })
    const { result } = renderUploads()
    await act(async () => {
      result.current.addFiles([makeFile(name, { type })])
    })
    await waitFor(() => expect(result.current.items[0].status).toBe("ready"))
    return (captured[0].headers as Record<string, string>)["Content-Type"]
  }

  it("keeps a real (non-octet) file.type as-is", async () => {
    expect(await contentTypeFor("a.png", "image/png")).toBe("image/png")
  })

  it("maps a known extension when file.type is application/octet-stream", async () => {
    // .md is in EXT_MIME → text/markdown, overriding the octet-stream type.
    expect(await contentTypeFor("readme.md", "application/octet-stream")).toBe("text/markdown")
  })

  it("maps a known extension when file.type is empty", async () => {
    expect(await contentTypeFor("data.json", "")).toBe("application/json")
  })

  it("falls back to octet-stream for an allowed extension not in the mime map", async () => {
    // .webp is an allowed extension (validateFiles accepts it) but has no
    // EXT_MIME entry, so guessMime drops through to octet-stream.
    expect(await contentTypeFor("photo.webp", "")).toBe("application/octet-stream")
  })

  it("falls back to octet-stream for a file with an empty extension", async () => {
    // Trailing-dot name → split(".").pop() === "" → empty ext passes
    // validation and trips guessMime's no-extension branch.
    expect(await contentTypeFor("archive.", "")).toBe("application/octet-stream")
  })
})

// ── addFiles: error paths ─────────────────────────────────────────────────────

describe("useFileUploads - upload failures", () => {
  it("uses the server-provided error message on a non-ok response", async () => {
    wireFetch({
      upload: () => Promise.resolve(errResponse(413, { error: "file too large server-side" })),
    })
    const { result } = renderUploads()

    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })

    await waitFor(() => expect(result.current.items[0].status).toBe("failed"))
    expect(result.current.items[0].error).toBe("file too large server-side")
    expect(result.current.hasFailures).toBe(true)
    expect(result.current.allReady).toBe(false)
    expect(result.current.readyIds).toEqual([])
  })

  it("falls back to HTTP <status> when the error body has no message", async () => {
    // json() resolves to an object without `error` → data.error ?? `Upload failed`.
    wireFetch({
      upload: () => Promise.resolve(errResponse(500, {})),
    })
    const { result } = renderUploads()

    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })

    await waitFor(() => expect(result.current.items[0].status).toBe("failed"))
    expect(result.current.items[0].error).toBe("Upload failed: 500")
  })

  it("falls back to HTTP <status> when the error body fails to parse as JSON", async () => {
    // r.json() rejects → catch(() => ({ error: `HTTP ${status}` })) kicks in.
    wireFetch({
      upload: () => Promise.resolve(errResponse(502, null, /* jsonRejects */ true)),
    })
    const { result } = renderUploads()

    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })

    await waitFor(() => expect(result.current.items[0].status).toBe("failed"))
    expect(result.current.items[0].error).toBe("HTTP 502")
  })

  it("captures a thrown Error's message when fetch rejects (network failure)", async () => {
    wireFetch({
      upload: () => Promise.reject(new Error("network down")),
    })
    const { result } = renderUploads()

    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })

    await waitFor(() => expect(result.current.items[0].status).toBe("failed"))
    expect(result.current.items[0].error).toBe("network down")
  })

  it("stringifies a non-Error rejection value", async () => {
    wireFetch({
      // eslint-disable-next-line prefer-promise-reject-errors
      upload: () => Promise.reject("plain string boom"),
    })
    const { result } = renderUploads()

    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })

    await waitFor(() => expect(result.current.items[0].status).toBe("failed"))
    expect(result.current.items[0].error).toBe("plain string boom")
  })
})

// ── remove ────────────────────────────────────────────────────────────────────

describe("useFileUploads - remove", () => {
  it("drops the item and hard-deletes the uploaded file from storage", async () => {
    const row = uploadedFile({ id: "f-del" })
    wireFetch({ upload: () => Promise.resolve(okJson({ file: row })) })
    const { result } = renderUploads()

    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })
    await waitFor(() => expect(result.current.items[0].status).toBe("ready"))
    const localId = result.current.items[0].local_id

    await act(async () => {
      await result.current.remove(localId)
    })

    expect(result.current.items).toHaveLength(0)
    const delCalls = fetchMock.mock.calls.filter(
      (c) => (c[1]?.method ?? "").toUpperCase() === "DELETE",
    )
    expect(delCalls).toHaveLength(1)
    expect(delCalls[0][0]).toBe("/v1/files/f-del")
    expect(delCalls[0][1].credentials).toBe("include")
  })

  it("does not issue a DELETE for an item that never finished uploading", async () => {
    // Hold the upload open so the item stays in "uploading" (no file id).
    let resolveUpload: ((v: unknown) => void) | undefined
    wireFetch({
      upload: () => new Promise((res) => { resolveUpload = res }),
    })
    const { result } = renderUploads()

    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })
    await waitFor(() => expect(result.current.items[0].status).toBe("uploading"))
    const localId = result.current.items[0].local_id

    await act(async () => {
      await result.current.remove(localId)
    })

    expect(result.current.items).toHaveLength(0)
    const delCalls = fetchMock.mock.calls.filter(
      (c) => (c[1]?.method ?? "").toUpperCase() === "DELETE",
    )
    expect(delCalls).toHaveLength(0)

    // Let the dangling upload settle so it doesn't leak across tests.
    await act(async () => {
      resolveUpload?.(okJson({ file: uploadedFile() }))
    })
  })

  it("swallows a failing storage DELETE without throwing", async () => {
    const row = uploadedFile({ id: "f-delfail" })
    wireFetch({
      upload: () => Promise.resolve(okJson({ file: row })),
      del: () => Promise.reject(new Error("storage offline")),
    })
    const { result } = renderUploads()

    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })
    await waitFor(() => expect(result.current.items[0].status).toBe("ready"))
    const localId = result.current.items[0].local_id

    // Must not reject even though the DELETE fetch rejects.
    await act(async () => {
      await expect(result.current.remove(localId)).resolves.toBeUndefined()
    })
    expect(result.current.items).toHaveLength(0)
  })
})

// ── retry ─────────────────────────────────────────────────────────────────────

describe("useFileUploads - retry", () => {
  it("re-uploads a failed file by removing it and re-adding its raw", async () => {
    // First attempt fails, the retried attempt succeeds.
    let attempt = 0
    wireFetch({
      upload: () => {
        attempt += 1
        return attempt === 1
          ? Promise.resolve(errResponse(500, { error: "boom" }))
          : Promise.resolve(okJson({ file: uploadedFile({ id: "f-retried" }) }))
      },
    })
    const { result } = renderUploads()

    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })
    await waitFor(() => expect(result.current.items[0].status).toBe("failed"))
    const failedId = result.current.items[0].local_id

    await act(async () => {
      result.current.retry(failedId)
    })

    await waitFor(() => expect(result.current.items[0].status).toBe("ready"))
    expect(result.current.items[0].file?.id).toBe("f-retried")
    expect(result.current.items[0].local_id).not.toBe(failedId)
  })

  it("is a no-op for an unknown id (no raw to retry)", async () => {
    const { result } = renderUploads()
    await act(async () => {
      result.current.retry("does-not-exist")
    })
    expect(result.current.items).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

// ── clear + derived flags ─────────────────────────────────────────────────────

describe("useFileUploads - clear + derived state", () => {
  it("clear() empties the tray", async () => {
    const { result } = renderUploads()
    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })
    await waitFor(() => expect(result.current.items).toHaveLength(1))

    act(() => {
      result.current.clear()
    })
    expect(result.current.items).toHaveLength(0)
    expect(result.current.readyIds).toEqual([])
    // Empty tray counts as allReady (length === 0 short-circuit).
    expect(result.current.allReady).toBe(true)
    expect(result.current.hasFailures).toBe(false)
  })

  it("reports allReady=false while an upload is still in flight", async () => {
    let resolveUpload: ((v: unknown) => void) | undefined
    wireFetch({
      upload: () => new Promise((res) => { resolveUpload = res }),
    })
    const { result } = renderUploads()

    await act(async () => {
      result.current.addFiles([makeFile("a.txt", { type: "text/plain" })])
    })
    await waitFor(() => expect(result.current.items[0].status).toBe("uploading"))

    expect(result.current.allReady).toBe(false)
    expect(result.current.readyIds).toEqual([])

    await act(async () => {
      resolveUpload?.(okJson({ file: uploadedFile({ id: "f-late" }) }))
    })
    await waitFor(() => expect(result.current.items[0].status).toBe("ready"))
    expect(result.current.allReady).toBe(true)
    expect(result.current.readyIds).toEqual(["f-late"])
  })

  it("only includes ready items with a file row in readyIds", async () => {
    // One success, one failure → readyIds has just the successful id.
    let attempt = 0
    wireFetch({
      upload: () => {
        attempt += 1
        return attempt === 1
          ? Promise.resolve(okJson({ file: uploadedFile({ id: "f-ok" }) }))
          : Promise.resolve(errResponse(500, { error: "no" }))
      },
    })
    const { result } = renderUploads()

    await act(async () => {
      result.current.addFiles([
        makeFile("a.txt", { type: "text/plain" }),
        makeFile("b.txt", { type: "text/plain" }),
      ])
    })

    await waitFor(() => {
      const statuses = result.current.items.map((x) => x.status).sort()
      expect(statuses).toEqual(["failed", "ready"])
    })
    expect(result.current.readyIds).toEqual(["f-ok"])
    expect(result.current.hasFailures).toBe(true)
    expect(result.current.allReady).toBe(false)
  })
})
