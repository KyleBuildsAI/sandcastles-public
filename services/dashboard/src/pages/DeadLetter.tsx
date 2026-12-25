import { useState } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { Link } from "react-router-dom"
import { apiFetch } from "../lib/api"
import { AlertOctagon, RotateCcw, Trash2, ChevronDown, ChevronRight, Inbox } from "../components/lucide"

interface DeadLetterRow {
  id: string
  queue_name: string
  job_id: string
  job_name: string
  job_data: Record<string, unknown>
  error_message: string | null
  error_stack: string | null
  attempts_made: number
  max_attempts: number
  failure_kind: "error" | "stalled"
  task_id: string | null
  cid: string | null
  status: "dead" | "retried" | "resolved"
  failed_at: string
  retried_at: string | null
  retry_job_id: string | null
}

interface ListResponse {
  rows: DeadLetterRow[]
  total: number
  counts: Record<string, number>
}

function timeAgo(iso: string): string {
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return `${Math.floor(s / 86400)}d ago`
}

const STATUS_STYLE: Record<string, string> = {
  dead: "bg-red-500/15 text-red-400 border-red-500/30",
  retried: "bg-sc-accent/15 text-sc-accent border-sc-accent/30",
  resolved: "bg-sc-surface2 text-sc-dim border-sc-border",
}

function Row({ row, onRetry, onResolve, busy }: {
  row: DeadLetterRow
  onRetry: (id: string) => void
  onResolve: (id: string) => void
  busy: string | null
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className="border-b border-sc-border last:border-0">
      <div className="flex items-start gap-3 px-4 py-3">
        <button onClick={() => setOpen((v) => !v)} className="mt-0.5 text-sc-dim hover:text-sc-muted" aria-label="Expand">
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-mono text-sm text-sc-fg">{row.job_name}</span>
            <span className={`text-[10px] uppercase px-1.5 py-0.5 rounded border ${STATUS_STYLE[row.status]}`}>{row.status}</span>
            {row.failure_kind === "stalled" && (
              <span className="text-[10px] uppercase px-1.5 py-0.5 rounded border bg-yellow-500/15 text-yellow-400 border-yellow-500/30">stalled</span>
            )}
            <span className="text-xs text-sc-dim">{row.queue_name}</span>
            <span className="text-xs text-sc-dim">· {row.attempts_made}/{row.max_attempts} attempts</span>
            <span className="text-xs text-sc-dim">· {timeAgo(row.failed_at)}</span>
          </div>
          <div className="mt-1 text-sm text-red-400/90 truncate">{row.error_message ?? "(no message)"}</div>
          {row.task_id && (
            <div className="mt-1 text-xs">
              <Link to={`/observability`} className="text-sc-accent hover:brightness-110">task {row.task_id.slice(0, 8)}</Link>
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {row.status === "dead" && (
            <>
              <button
                onClick={() => onRetry(row.id)}
                disabled={busy === row.id}
                className="inline-flex items-center gap-1 text-xs px-2.5 py-1.5 rounded-md bg-sc-accent/15 text-sc-accent border border-sc-accent/30 hover:brightness-110 disabled:opacity-50"
              >
                <RotateCcw size={13} /> {busy === row.id ? "Retrying…" : "Retry"}
              </button>
              <button
                onClick={() => onResolve(row.id)}
                disabled={busy === row.id}
                className="inline-flex items-center gap-1 text-xs px-2 py-1.5 rounded-md text-sc-dim border border-sc-border hover:text-sc-muted disabled:opacity-50"
                title="Dismiss without retrying"
              >
                <Trash2 size={13} />
              </button>
            </>
          )}
          {row.status === "retried" && row.retry_job_id && (
            <span className="text-xs text-sc-dim">→ job {row.retry_job_id}</span>
          )}
        </div>
      </div>
      {open && (
        <div className="px-4 pb-3 pl-11 space-y-2">
          <div>
            <div className="text-[11px] uppercase text-sc-dim mb-1">Payload</div>
            <pre className="text-xs bg-sc-surface2 border border-sc-border rounded p-2 overflow-x-auto">{JSON.stringify(row.job_data, null, 2)}</pre>
          </div>
          {row.error_stack && (
            <div>
              <div className="text-[11px] uppercase text-sc-dim mb-1">Stack</div>
              <pre className="text-xs bg-sc-surface2 border border-sc-border rounded p-2 overflow-x-auto max-h-64">{row.error_stack}</pre>
            </div>
          )}
          <div className="text-xs text-sc-dim">job id {row.job_id}{row.cid ? ` · cid ${row.cid}` : ""}</div>
        </div>
      )}
    </div>
  )
}

export default function DeadLetter() {
  const qc = useQueryClient()
  const [status, setStatus] = useState<"dead" | "retried" | "resolved" | "all">("dead")
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const { data, isLoading, error } = useQuery<ListResponse>({
    queryKey: ["dead-letter", status],
    queryFn: () => apiFetch(`/v1/dead-letter?limit=100${status === "all" ? "" : `&status=${status}`}`),
    refetchInterval: 5000,
  })

  const refresh = () => qc.invalidateQueries({ queryKey: ["dead-letter"] })

  async function onRetry(id: string) {
    setBusy(id); setNotice(null)
    try {
      const r = await apiFetch<{ retried: boolean; job_id: string }>(`/v1/dead-letter/${id}/retry`, { method: "POST" })
      setNotice(`Retried - re-enqueued as job ${r.job_id}.`)
      await refresh()
    } catch (e) {
      setNotice(`Retry failed: ${e instanceof Error ? e.message : String(e)}`)
    } finally { setBusy(null) }
  }

  async function onResolve(id: string) {
    setBusy(id); setNotice(null)
    try {
      await apiFetch(`/v1/dead-letter/${id}/resolve`, { method: "POST" })
      await refresh()
    } catch (e) {
      setNotice(`Resolve failed: ${e instanceof Error ? e.message : String(e)}`)
    } finally { setBusy(null) }
  }

  async function onSelfTest() {
    setNotice(null)
    try {
      await apiFetch(`/v1/dead-letter/_selftest`, { method: "POST" })
      setNotice("Self-test job enqueued - it will fail permanently and appear below in a few seconds.")
      setTimeout(refresh, 2500)
    } catch (e) {
      setNotice(`Self-test failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const counts = data?.counts ?? { dead: 0, retried: 0, resolved: 0 }

  return (
    <div className="max-w-5xl mx-auto px-4 py-6">
      <div className="flex items-center gap-3 mb-1">
        <AlertOctagon size={22} className="text-red-400" />
        <h1 className="text-xl font-semibold text-sc-fg">Dead Letters</h1>
      </div>
      <p className="text-sm text-sc-muted mb-4">
        Jobs that failed permanently (retries exhausted, or a worker crashed mid-job). Nothing vanishes:
        inspect the error and payload, then retry to re-enqueue with fresh attempts.
      </p>

      <div className="flex items-center gap-2 mb-4 flex-wrap">
        {(["dead", "retried", "resolved", "all"] as const).map((s) => (
          <button
            key={s}
            onClick={() => setStatus(s)}
            className={`text-xs px-3 py-1.5 rounded-full border capitalize ${
              status === s ? "bg-sc-accent/15 text-sc-accent border-sc-accent/30" : "text-sc-dim border-sc-border hover:text-sc-muted"
            }`}
          >
            {s}{s !== "all" && counts[s] != null ? ` (${counts[s]})` : ""}
          </button>
        ))}
        <button
          onClick={onSelfTest}
          className="ml-auto text-xs px-3 py-1.5 rounded-md border border-sc-border text-sc-dim hover:text-sc-muted"
          title="Enqueue a harmless job that fails permanently, to verify the dead-letter pipeline"
        >
          Run self-test
        </button>
      </div>

      {notice && (
        <div className="mb-3 text-sm px-3 py-2 rounded-md border border-sc-accent/30 bg-sc-accent/10 text-sc-fg">{notice}</div>
      )}

      <div className="rounded-lg border border-sc-border bg-sc-surface overflow-hidden">
        {isLoading && <div className="px-4 py-8 text-center text-sc-dim text-sm">Loading…</div>}
        {error && <div className="px-4 py-8 text-center text-red-400 text-sm">Failed to load dead letters.</div>}
        {!isLoading && !error && (data?.rows.length ?? 0) === 0 && (
          <div className="px-4 py-12 text-center text-sc-dim">
            <Inbox size={28} className="mx-auto mb-2 opacity-60" />
            <div className="text-sm">No {status === "all" ? "" : status} jobs. Permanent failures will appear here.</div>
          </div>
        )}
        {data?.rows.map((row) => (
          <Row key={row.id} row={row} onRetry={onRetry} onResolve={onResolve} busy={busy} />
        ))}
      </div>
    </div>
  )
}
