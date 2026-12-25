/**
 * Plan Card view rendered in the left pane during Phase 3 (Approve).
 * Surface matches §A.5: summary, steps, cost/duration brackets,
 * external resources, sensitive operations, output format, and four
 * action buttons with Approve as the default-focused option.
 */
import { useEffect, useRef, useState } from "react"
import { CheckCircle2, Pencil, RotateCcw, X, AlertTriangle, Clock, DollarSign, Zap, FileText, Globe, Wrench } from "../../components/lucide"
import { apiFetch } from "../../lib/api"
import type { PlanCardData } from "./types"

interface Props {
  taskId: string
  planCard: PlanCardData
  onResolved: (newPhase: string) => void
}

export default function PlanCard({ taskId, planCard, onResolved }: Props) {
  const approveRef = useRef<HTMLButtonElement>(null)
  const [submitting, setSubmitting] = useState<null | "approved" | "edited" | "restarted" | "rejected">(null)
  const [error, setError] = useState<string | null>(null)
  const [editText, setEditText] = useState("")
  const [editing, setEditing] = useState(false)

  // Default focus on Approve per §A.5 ("a quick Enter approves the safest option").
  useEffect(() => { approveRef.current?.focus() }, [])

  const respond = async (action: "approved" | "edited" | "restarted" | "rejected", edits?: Array<{ target: string; change: string }>) => {
    if (submitting !== null) return
    setSubmitting(action)
    setError(null)
    try {
      await apiFetch(`/v1/tasks/${taskId}/plan-card/respond`, {
        method: "POST",
        body: JSON.stringify(edits ? { action, edits } : { action }),
      })
      const newPhase = action === "approved" ? "execute"
                    : action === "rejected" ? "cancelled"
                    : action === "restarted" ? "intake" : "plan"
      onResolved(newPhase)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed")
      setSubmitting(null)
    }
  }

  const costMin = Number(planCard.estimated_cost_min)
  const costMax = Number(planCard.estimated_cost_max)

  return (
    <div className="flex flex-col bg-sc-surface border border-sc-border rounded-xl overflow-hidden">
      <header className="px-4 py-3 border-b border-sc-border flex items-start gap-3">
        <FileText size={16} className="text-sc-accent shrink-0 mt-0.5" />
        <div className="flex-1 min-w-0">
          <div className="text-[10px] uppercase tracking-wider text-sc-dim">Plan Card · pending approval</div>
          <h2 className="text-sm font-semibold text-white">{planCard.summary}</h2>
        </div>
        {planCard.best_effort_low_confidence && (
          <span className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-yellow-500/15 border border-yellow-500/30 text-yellow-300 text-[10px] font-medium">
            <AlertTriangle size={10} /> low confidence
          </span>
        )}
      </header>

      <div className="p-4 space-y-4">
        {/* Estimates */}
        <div className="grid grid-cols-2 gap-3">
          <div className="rounded-lg border border-sc-border bg-sc-bg/50 p-3">
            <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-sc-dim mb-1">
              <DollarSign size={11} /> estimated cost
            </div>
            <div className="text-lg font-mono text-white">${costMin.toFixed(4)} - ${costMax.toFixed(4)}</div>
          </div>
          <div className="rounded-lg border border-sc-border bg-sc-bg/50 p-3">
            <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-sc-dim mb-1">
              <Clock size={11} /> estimated duration
            </div>
            <div className="text-lg font-mono text-white">{planCard.estimated_duration_seconds_min}s - {planCard.estimated_duration_seconds_max}s</div>
          </div>
        </div>

        {/* Steps */}
        <div>
          <div className="text-[10px] uppercase tracking-wider text-sc-dim mb-1.5">Steps ({planCard.steps.length})</div>
          <ol className="space-y-1.5">
            {planCard.steps.map((s, i) => (
              <li key={s.id} className="flex items-start gap-3 text-sm">
                <span className="shrink-0 w-6 h-6 rounded-full bg-sc-elevated text-sc-muted text-xs flex items-center justify-center font-mono">{i + 1}</span>
                <div className="flex-1 min-w-0">
                  <div className="text-sc-text-bright">{s.description}</div>
                  <div className="text-[10px] text-sc-dim flex items-center gap-2 mt-0.5">
                    <span className="inline-flex items-center gap-1"><Zap size={10} /> {s.agent_type}</span>
                    {s.depends_on.length > 0 && <span>depends on {s.depends_on.join(", ")}</span>}
                  </div>
                </div>
              </li>
            ))}
          </ol>
        </div>

        {/* External resources */}
        {((planCard.external_resources.domains?.length ?? 0) > 0 || (planCard.external_resources.tools?.length ?? 0) > 0) && (
          <div>
            <div className="text-[10px] uppercase tracking-wider text-sc-dim mb-1.5">External resources</div>
            <div className="flex flex-wrap gap-1.5">
              {planCard.external_resources.domains?.map((d) => (
                <span key={d} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sc-elevated border border-sc-border-strong text-[11px] text-sc-text-secondary">
                  <Globe size={10} /> {d}
                </span>
              ))}
              {planCard.external_resources.tools?.map((t) => (
                <span key={t} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sc-elevated border border-sc-border-strong text-[11px] text-sc-text-secondary">
                  <Wrench size={10} /> {t}
                </span>
              ))}
            </div>
          </div>
        )}

        {/* Sensitive operations */}
        {planCard.sensitive_operations.length > 0 && (
          <div className="rounded-lg border border-red-500/40 bg-red-950/30 p-3">
            <div className="flex items-center gap-1.5 text-xs text-red-300 font-medium mb-1.5">
              <AlertTriangle size={12} /> Sensitive operations ({planCard.sensitive_operations.length})
            </div>
            <ul className="space-y-1 text-xs text-red-200">
              {planCard.sensitive_operations.map((op, i) => (
                <li key={i}>
                  <span className="px-1.5 py-0.5 rounded bg-red-500/20 text-[10px] uppercase mr-1.5">tier {op.tier}</span>
                  <span className="text-red-200/80">{op.category}</span> · {op.operation}
                </li>
              ))}
            </ul>
            <p className="text-[10px] text-red-300/70 mt-2">Tier 3 operations require PIN entry at execution time and never auto-approve.</p>
          </div>
        )}

        {/* Output format */}
        <div className="text-xs text-sc-dim">
          Output format: <span className="text-sc-text-secondary font-mono">{planCard.output_format}</span>
        </div>

        {/* Edit panel */}
        {editing && (
          <div className="rounded-lg border border-sc-accent/40 bg-sc-accent/30 p-3">
            <label className="text-[10px] uppercase tracking-wider text-sc-accent block mb-1">Edit instructions</label>
            <textarea
              value={editText}
              onChange={(e) => setEditText(e.target.value)}
              rows={3}
              placeholder="e.g., Use arxiv only for sources; skip step 3."
              className="w-full bg-sc-bg border border-sc-border-strong rounded px-2 py-1.5 text-xs text-sc-text-bright"
            />
            <div className="flex items-center justify-end gap-2 mt-2">
              <button
                onClick={() => { setEditing(false); setEditText("") }}
                disabled={submitting !== null}
                className="px-3 py-1 rounded text-xs text-sc-muted hover:text-white"
              >Cancel</button>
              <button
                onClick={() => respond("edited", [{ target: "all", change: editText }])}
                disabled={!editText.trim() || submitting !== null}
                className="px-3 py-1 rounded text-xs bg-sc-accent hover:bg-sc-accent-hover text-white disabled:opacity-50"
              >Submit edits</button>
            </div>
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-red-500/40 bg-red-950/30 p-2 text-xs text-red-300">{error}</div>
        )}
      </div>

      {/* Action buttons */}
      {!editing && (
        <footer className="px-4 py-3 border-t border-sc-border flex flex-wrap gap-2 justify-end">
          <button
            onClick={() => respond("rejected")}
            disabled={submitting !== null}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-sc-muted hover:text-red-400 disabled:opacity-50"
          >
            <X size={12} /> Reject
          </button>
          <button
            onClick={() => respond("restarted")}
            disabled={submitting !== null}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright disabled:opacity-50"
          >
            <RotateCcw size={12} /> Restart
          </button>
          <button
            onClick={() => setEditing(true)}
            disabled={submitting !== null}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright disabled:opacity-50"
          >
            <Pencil size={12} /> Edit
          </button>
          <button
            ref={approveRef}
            onClick={() => respond("approved")}
            disabled={submitting !== null}
            className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs bg-sc-accent hover:bg-sc-accent-hover text-white font-medium disabled:opacity-50 focus:ring-2 focus:ring-sc-accent"
          >
            <CheckCircle2 size={12} /> {submitting === "approved" ? "Approving…" : "Approve"}
          </button>
        </footer>
      )}
    </div>
  )
}
