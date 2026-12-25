/**
 * Hook: debounced autosave for workspace artifacts.
 *
 * Owns the "saving / saved / unsaved / failed" state, the debounce
 * timer, and the actual PATCH /v1/artifacts/:id request. Editor
 * components call `markDirty(payload)` whenever the user edits, and
 * the hook batches into a single PATCH after `delayMs` of quiet.
 *
 * The payload is whatever subset of {title, content, structured_data}
 * the editor wants to persist this round.
 */
import { useEffect, useRef, useState, useCallback } from "react"
import { apiFetch } from "../../lib/api"

export type SaveStatus = "idle" | "saving" | "saved" | "dirty" | "error"

export interface AutosavePayload {
  title?: string
  content?: string | null
  structured_data?: unknown
  autosave_enabled?: boolean
}

export function useArtifactAutosave(artifactId: string | null, opts?: { delayMs?: number }) {
  const delay = opts?.delayMs ?? 900
  const [status, setStatus] = useState<SaveStatus>("idle")
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const pending = useRef<AutosavePayload | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const inflight = useRef<Promise<void> | null>(null)

  const flush = useCallback(async () => {
    if (!artifactId || !pending.current) return
    const payload = pending.current
    pending.current = null
    setStatus("saving")
    setErrorMsg(null)
    try {
      await apiFetch(`/v1/artifacts/${artifactId}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      })
      setStatus(pending.current ? "dirty" : "saved")
      setLastSavedAt(new Date())
    } catch (err) {
      setStatus("error")
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }, [artifactId])

  const markDirty = useCallback((payload: AutosavePayload) => {
    if (!artifactId) return
    pending.current = { ...(pending.current ?? {}), ...payload }
    setStatus("dirty")
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      // Avoid stacking concurrent PATCHes - chain through inflight.
      const next = (inflight.current ?? Promise.resolve()).then(flush)
      inflight.current = next
      next.finally(() => { if (inflight.current === next) inflight.current = null })
    }, delay)
  }, [artifactId, flush, delay])

  // Force-save (called from Save button). Skips debounce.
  const saveNow = useCallback(async () => {
    if (timer.current) clearTimeout(timer.current)
    if (!pending.current) {
      setStatus("saved")
      return
    }
    await flush()
  }, [flush])

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current) }, [])

  return { status, lastSavedAt, errorMsg, markDirty, saveNow }
}
