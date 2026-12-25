/**
 * ScheduleQuickCreate — a compact "schedule this" dialog opened from the
 * composer "+" menu. Describe a task in plain English; Claude turns it
 * into a schedule (generate-from-prompt) and we create it (POST
 * /v1/schedules) without leaving the chat. Mirrors the Scheduled Tasks
 * page's AI flow but one-shot: generate the draft, then create it.
 */
import { useState } from "react"
import { createPortal } from "react-dom"
import { CalendarClock, Loader2, X, Check } from "../../components/lucide"
import { apiFetch } from "../../lib/api"

interface Draft { name: string; description: string; cron: string; timezone: string; prompt: string }

export function ScheduleQuickCreate({ projectId, onClose }: { projectId: string | null; onClose: () => void }) {
  const [desc, setDesc] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [created, setCreated] = useState<{ name: string; cron: string } | null>(null)

  const submit = async () => {
    const trimmed = desc.trim()
    if (!trimmed || busy) return
    setBusy(true); setError(null)
    try {
      const gen = await apiFetch<{ draft: Draft; cron_valid: boolean; cron_error: string | null }>(
        "/v1/schedules/generate-from-prompt",
        { method: "POST", body: JSON.stringify({ description: trimmed }) },
      )
      if (!gen.cron_valid) {
        setError(`Couldn't work out a valid schedule (${gen.cron_error ?? "invalid timing"}). Try rephrasing when it should run.`)
        return
      }
      await apiFetch("/v1/schedules", {
        method: "POST",
        body: JSON.stringify({
          name: gen.draft.name,
          description: gen.draft.description || undefined,
          cron: gen.draft.cron,
          timezone: gen.draft.timezone,
          prompt: gen.draft.prompt,
          project_id: projectId || undefined,
          enabled: true,
        }),
      })
      setCreated({ name: gen.draft.name, cron: gen.draft.cron })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4" onClick={onClose}>
      <div className="w-full max-w-md bg-sc-surface border border-sc-border-strong rounded-xl shadow-2xl p-5" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <CalendarClock size={18} className="text-sc-accent" />
            <h2 className="text-base font-semibold text-white">Schedule a task</h2>
          </div>
          <button onClick={onClose} className="text-sc-dim hover:text-white" aria-label="Close"><X size={16} /></button>
        </div>
        {created ? (
          <div className="text-sm text-sc-text">
            <div className="flex items-center gap-2 text-emerald-300 mb-2"><Check size={16} /> Scheduled “{created.name}”.</div>
            <p className="text-xs text-sc-dim">Cron <span className="font-mono text-sc-muted">{created.cron}</span>. Edit or pause it any time in Scheduled Tasks.</p>
            <button onClick={onClose} className="mt-4 w-full px-3 py-2 rounded-lg text-sm bg-sc-accent text-white hover:bg-sc-accent-hover">Done</button>
          </div>
        ) : (
          <>
            <p className="text-xs text-sc-dim mb-2">Describe what should run and when — Claude turns it into a schedule.</p>
            <textarea
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
              rows={3}
              autoFocus
              disabled={busy}
              onKeyDown={(e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submit() }}
              placeholder="e.g. Every weekday at 8am, summarize my unread emails"
              className="w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-sm text-sc-text-bright mb-3 disabled:opacity-50"
            />
            {error && <div className="mb-3 px-2 py-1.5 text-[11px] text-red-300 bg-red-500/10 border border-red-500/30 rounded">{error}</div>}
            <button
              onClick={submit}
              disabled={!desc.trim() || busy}
              className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-sm bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50"
            >
              {busy ? <><Loader2 size={14} className="animate-spin" /> Creating…</> : "Create scheduled task"}
            </button>
          </>
        )}
      </div>
    </div>,
    document.body,
  )
}
