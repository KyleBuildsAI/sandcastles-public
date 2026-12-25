/**
 * Raw-bytes upload into a Code session workspace (the /v1/files pattern:
 * body = file bytes, X-Filename header, optional X-Path subdirectory).
 * Shared by the explorer panel and the composer's attach button.
 */
export async function uploadToWorkspace(sessionId: string, file: File, subdir = ""): Promise<{ path: string }> {
  const token = localStorage.getItem("sandcastles_token")
  const headers: Record<string, string> = { "X-Filename": file.name }
  if (subdir) headers["X-Path"] = subdir
  if (token) headers["Authorization"] = `Bearer ${token}`
  const res = await fetch(`/v1/code/sessions/${sessionId}/upload`, {
    method: "POST",
    headers,
    body: file,
    credentials: "include",
  })
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }))
    throw new Error(body.error || `HTTP ${res.status}`)
  }
  return res.json()
}

export function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}
