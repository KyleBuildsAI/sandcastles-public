/**
 * Shared types for chat file uploads. The "pending" record is the
 * client-side ephemeral state while a file is uploading; once the
 * upload completes the record carries a real backend file id.
 */

export interface UploadedFile {
  id: string
  conversation_id: string | null
  project_id: string | null
  original_filename: string
  mime_type: string
  file_extension: string | null
  size_bytes: number
  storage_path: string
  scope: "chat" | "project" | "library"
  status: "pending" | "uploading" | "uploaded" | "processing" | "ready" | "failed" | "deleted"
  extracted_text_preview: string | null
  metadata: Record<string, unknown>
  created_at: string
  updated_at: string
}

export interface PendingAttachment {
  /** Local id used by the UI tray. Becomes file.id once uploaded. */
  local_id: string
  /** Real file row when upload succeeded. */
  file: UploadedFile | null
  /** The native File object; kept around so we can show local
   *  previews / retry uploads without a re-pick. */
  raw: File | null
  status: "pending" | "uploading" | "ready" | "failed"
  progress: number
  error: string | null
}

export const ALLOWED_EXTENSIONS = [
  "pdf", "txt", "md", "markdown", "docx", "csv", "xlsx", "xls", "json",
  "html", "htm", "css", "js", "ts", "tsx", "jsx", "py", "sh", "yaml", "yml",
  "xml", "png", "jpg", "jpeg", "webp", "gif", "svg",
] as const

export const MAX_FILES = 10
export const MAX_FILE_BYTES = 25 * 1024 * 1024 // 25 MB

export interface FileValidationError {
  filename: string
  reason: string
}

export function validateFiles(files: File[], existingCount: number): { ok: File[]; errors: FileValidationError[] } {
  const ok: File[] = []
  const errors: FileValidationError[] = []
  for (const f of files) {
    if (existingCount + ok.length >= MAX_FILES) {
      errors.push({ filename: f.name, reason: `Too many files (max ${MAX_FILES})` })
      continue
    }
    if (f.size === 0) { errors.push({ filename: f.name, reason: "File is empty" }); continue }
    if (f.size > MAX_FILE_BYTES) {
      errors.push({ filename: f.name, reason: `Too large (max ${Math.round(MAX_FILE_BYTES / (1024 * 1024))} MB)` })
      continue
    }
    const ext = (f.name.split(".").pop() ?? "").toLowerCase()
    if (ext && !ALLOWED_EXTENSIONS.includes(ext as typeof ALLOWED_EXTENSIONS[number])) {
      errors.push({ filename: f.name, reason: `Unsupported file type (.${ext})` })
      continue
    }
    ok.push(f)
  }
  return { ok, errors }
}
