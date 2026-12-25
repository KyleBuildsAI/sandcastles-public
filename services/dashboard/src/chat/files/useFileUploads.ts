/**
 * useFileUploads - composer-side state for pending and completed
 * attachments.
 *
 * Each file goes through: pending → uploading → ready (or failed).
 * The hook auto-uploads on add, exposes the list to the tray, and
 * returns the file ids when the user sends. After send the caller
 * calls clear().
 *
 * Uploads use raw POST (server expects bytes via express.raw) with
 * X-Filename / X-Conversation-Id / X-Project-Id headers - see
 * services/api/src/routes/files.ts.
 */
import { useCallback, useState } from "react"
import {
  validateFiles, type PendingAttachment, type UploadedFile,
  type FileValidationError,
} from "./types"

export interface UseFileUploadsOpts {
  conversationId: string | null
  projectId: string | null
  onError?: (errors: FileValidationError[]) => void
}

export function useFileUploads({ conversationId, projectId, onError }: UseFileUploadsOpts) {
  const [items, setItems] = useState<PendingAttachment[]>([])

  const addFiles = useCallback((files: File[]) => {
    const { ok, errors } = validateFiles(files, items.length)
    if (errors.length > 0) onError?.(errors)
    if (ok.length === 0) return
    const seeds: PendingAttachment[] = ok.map((f) => ({
      local_id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      file: null,
      raw: f,
      status: "pending",
      progress: 0,
      error: null,
    }))
    setItems((prev) => [...prev, ...seeds])
    // Fire uploads in parallel; per-item update via local id.
    for (const seed of seeds) void uploadOne(seed)
    async function uploadOne(seed: PendingAttachment) {
      if (!seed.raw) return
      setItems((prev) => prev.map((x) => x.local_id === seed.local_id ? { ...x, status: "uploading" } : x))
      try {
        // Browsers leave file.type empty for many extensions the OS
        // doesn't have a registered mime for (.md, .ts, .py, …). Map
        // a few common ones up front so the request looks reasonable;
        // the server still re-derives on its end for correctness.
        const headers: Record<string, string> = {
          "Content-Type": guessMime(seed.raw),
          "X-Filename": seed.raw.name,
        }
        if (conversationId) headers["X-Conversation-Id"] = conversationId
        if (projectId) headers["X-Project-Id"] = projectId
        const r = await fetch("/v1/files/upload", {
          method: "POST", headers, credentials: "include",
          body: await seed.raw.arrayBuffer(),
        })
        if (!r.ok) {
          const data = await r.json().catch(() => ({ error: `HTTP ${r.status}` }))
          throw new Error(data.error ?? `Upload failed: ${r.status}`)
        }
        const data = await r.json() as { file: UploadedFile }
        setItems((prev) => prev.map((x) => x.local_id === seed.local_id
          ? { ...x, file: data.file, status: "ready", progress: 100, error: null }
          : x,
        ))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        setItems((prev) => prev.map((x) => x.local_id === seed.local_id
          ? { ...x, status: "failed", error: msg }
          : x,
        ))
      }
    }
  }, [conversationId, projectId, items.length, onError])

  const remove = useCallback(async (local_id: string) => {
    const item = items.find((x) => x.local_id === local_id)
    setItems((prev) => prev.filter((x) => x.local_id !== local_id))
    // If a file was actually uploaded, hard-delete it from storage so
    // we don't leak bytes for files the user discarded before send.
    if (item?.file?.id) {
      try { await fetch(`/v1/files/${item.file.id}`, { method: "DELETE", credentials: "include" }) }
      catch { /* swallow - best effort */ }
    }
  }, [items])

  const retry = useCallback((local_id: string) => {
    const item = items.find((x) => x.local_id === local_id)
    if (!item?.raw) return
    setItems((prev) => prev.filter((x) => x.local_id !== local_id))
    addFiles([item.raw])
  }, [items, addFiles])

  const clear = useCallback(() => setItems([]), [])

  /** Returns the file ids that are ready to attach. Pending uploads
   *  are excluded - caller waits until everything is `ready`. */
  const readyIds = items.filter((x) => x.status === "ready" && x.file).map((x) => x.file!.id)
  const allReady = items.length === 0 || items.every((x) => x.status === "ready")
  const hasFailures = items.some((x) => x.status === "failed")

  return { items, addFiles, remove, retry, clear, readyIds, allReady, hasFailures }
}

const EXT_MIME: Record<string, string> = {
  txt: "text/plain", log: "text/plain",
  md: "text/markdown", markdown: "text/markdown", mdown: "text/markdown",
  csv: "text/csv",
  json: "application/json", jsonl: "application/json", ndjson: "application/json",
  yaml: "text/yaml", yml: "text/yaml",
  xml: "application/xml",
  html: "text/html", htm: "text/html",
  css: "text/css",
  js: "text/javascript", mjs: "text/javascript", cjs: "text/javascript",
  ts: "text/typescript", tsx: "text/typescript", jsx: "text/javascript",
  py: "text/x-python", rb: "text/plain", go: "text/plain", rs: "text/plain",
  java: "text/plain", kt: "text/plain", c: "text/plain", h: "text/plain",
  cpp: "text/plain", cc: "text/plain", hpp: "text/plain",
  cs: "text/plain", swift: "text/plain", php: "text/plain", lua: "text/plain",
  sh: "text/x-sh", bash: "text/x-sh", zsh: "text/x-sh", fish: "text/x-sh",
  sql: "text/plain", graphql: "text/plain", gql: "text/plain",
  toml: "text/plain", ini: "text/plain", env: "text/plain", conf: "text/plain",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
}

function guessMime(file: File): string {
  if (file.type && file.type !== "application/octet-stream") return file.type
  const ext = (file.name.split(".").pop() ?? "").toLowerCase()
  if (ext && EXT_MIME[ext]) return EXT_MIME[ext]
  return "application/octet-stream"
}
