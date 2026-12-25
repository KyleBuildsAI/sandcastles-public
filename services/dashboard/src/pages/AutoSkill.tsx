import { useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { Sparkles, Check, X, Eye, Trash2 } from "../components/lucide"

interface Candidate {
  id: string; name: string; slug: string; description: string
  category: string | null; status: string; test_passed: boolean | null
  test_results: Array<{ task_id: string; pass: boolean; reason: string }> | null
  pattern: { task_count: number; pattern_description: string | null }
  created_at: string
}

interface CandidateDetail extends Candidate {
  yaml_content: string; instructions: string; rejection_reason: string | null
}

interface Pattern {
  id: string; pattern_description: string | null; task_count: number
  status: string; created_at: string
}

const statusColors: Record<string, string> = {
  pending_review: "bg-yellow-500/20 text-yellow-400",
  approved: "bg-green-500/20 text-green-400",
  rejected: "bg-red-500/20 text-red-400",
  draft: "bg-sc-meta/20 text-sc-muted",
  testing: "bg-sc-accent/20 text-sc-accent",
  detected: "bg-sc-accent/20 text-sc-accent",
  generating: "bg-purple-500/20 text-purple-400",
  presented: "bg-yellow-500/20 text-yellow-400",
  dismissed: "bg-sc-meta/20 text-sc-muted",
}

function StatusBadge({ status }: { status: string }) {
  return <span className={`px-2 py-0.5 rounded text-xs font-medium ${statusColors[status] ?? "bg-sc-border-strong text-sc-text-secondary"}`}>{status}</span>
}

function YamlDialog({ candidateId, onClose }: { candidateId: string; onClose: () => void }) {
  const { data } = useQuery({
    queryKey: ["autoskill-candidate", candidateId],
    queryFn: () => apiFetch<CandidateDetail>(`/v1/autoskill/candidates/${candidateId}`),
  })

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-lg max-w-3xl w-full max-h-[80vh] overflow-auto p-4" onClick={(e) => e.stopPropagation()}>
        <div className="flex justify-between items-center mb-3">
          <h3 className="text-sm font-bold text-white">{data?.name ?? "Loading..."}</h3>
          <button onClick={onClose} className="text-sc-muted hover:text-white"><X size={18} /></button>
        </div>
        {data ? (
          <pre className="text-xs text-sc-text-secondary bg-sc-bg p-3 rounded overflow-x-auto whitespace-pre-wrap font-mono">{data.yaml_content}</pre>
        ) : <p className="text-sc-dim text-sm">Loading...</p>}
      </div>
    </div>
  )
}

function RejectDialog({ candidateId, onClose }: { candidateId: string; onClose: () => void }) {
  const [reason, setReason] = useState("")
  const qc = useQueryClient()
  const mutation = useMutation({
    mutationFn: () => apiFetch(`/v1/autoskill/candidates/${candidateId}/reject`, {
      method: "POST", body: JSON.stringify({ reason: reason || undefined }),
    }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["autoskill"] }); onClose() },
  })

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-lg max-w-md w-full p-4" onClick={(e) => e.stopPropagation()}>
        <h3 className="text-sm font-bold text-white mb-3">Reject Candidate</h3>
        <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional)"
          className="w-full bg-sc-elevated border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-secondary mb-3" />
        <div className="flex gap-2 justify-end">
          <button onClick={onClose} className="px-3 py-1.5 rounded text-sm text-sc-muted hover:text-white">Cancel</button>
          <button onClick={() => mutation.mutate()} disabled={mutation.isPending}
            className="px-3 py-1.5 rounded text-sm bg-red-600 text-white hover:bg-red-500 disabled:opacity-50">
            {mutation.isPending ? "Rejecting..." : "Reject"}
          </button>
        </div>
      </div>
    </div>
  )
}

function PendingReview() {
  const qc = useQueryClient()
  const [viewYaml, setViewYaml] = useState<string | null>(null)
  const [rejectId, setRejectId] = useState<string | null>(null)

  const { data } = useQuery({
    queryKey: ["autoskill", "pending"],
    queryFn: () => apiFetch<{ candidates: Candidate[] }>("/v1/autoskill/candidates?status=pending_review"),
  })

  const approveMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/autoskill/candidates/${id}/approve`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["autoskill"] }),
  })

  const candidates = data?.candidates ?? []

  if (candidates.length === 0) {
    return <p className="text-xs text-sc-dim py-4">No candidates pending review.</p>
  }

  return (
    <>
      <div className="space-y-3">
        {candidates.map((c) => {
          const passCount = c.test_results?.filter((r) => r.pass).length ?? 0
          const totalTests = c.test_results?.length ?? 0
          return (
            <div key={c.id} className="p-3 rounded-lg border border-yellow-500/20 bg-yellow-500/5">
              <div className="flex items-center gap-2 mb-1">
                <span className="text-sm font-medium text-white">{c.name}</span>
                {c.category ? <span className="text-[10px] px-1.5 py-0.5 rounded bg-sc-border-strong text-sc-text-secondary">{c.category}</span> : null}
                <span className="text-[10px] text-sc-dim ml-auto">{passCount}/{totalTests} tests passed</span>
              </div>
              <p className="text-xs text-sc-muted mb-2">{c.description}</p>
              <p className="text-[10px] text-sc-dim mb-2">Pattern: {c.pattern.pattern_description?.slice(0, 80)} ({c.pattern.task_count} tasks)</p>
              <div className="flex gap-2">
                <button onClick={() => setViewYaml(c.id)} className="flex items-center gap-1 px-2 py-1 rounded text-xs bg-sc-elevated text-sc-text-secondary hover:bg-sc-border-strong">
                  <Eye size={12} /> View YAML
                </button>
                <button onClick={() => approveMutation.mutate(c.id)} disabled={approveMutation.isPending}
                  className="flex items-center gap-1 px-2 py-1 rounded text-xs bg-green-600 text-white hover:bg-green-500 disabled:opacity-50">
                  <Check size={12} /> Approve
                </button>
                <button onClick={() => setRejectId(c.id)}
                  className="flex items-center gap-1 px-2 py-1 rounded text-xs bg-red-600/80 text-white hover:bg-red-500">
                  <X size={12} /> Reject
                </button>
              </div>
            </div>
          )
        })}
      </div>
      {viewYaml ? <YamlDialog candidateId={viewYaml} onClose={() => setViewYaml(null)} /> : null}
      {rejectId ? <RejectDialog candidateId={rejectId} onClose={() => setRejectId(null)} /> : null}
    </>
  )
}

function PatternsList() {
  const qc = useQueryClient()
  const { data } = useQuery({
    queryKey: ["autoskill", "patterns"],
    queryFn: () => apiFetch<{ patterns: Pattern[] }>("/v1/autoskill/patterns"),
  })

  const dismissMutation = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/autoskill/patterns/${id}/dismiss`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["autoskill"] }),
  })

  const patterns = data?.patterns ?? []
  if (patterns.length === 0) return <p className="text-xs text-sc-dim py-4">No patterns detected yet.</p>

  return (
    <div className="space-y-2">
      {patterns.map((p) => (
        <div key={p.id} className="flex items-center gap-3 p-2 rounded border border-sc-border bg-sc-surface/50">
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <StatusBadge status={p.status} />
              <span className="text-xs text-sc-dim">{p.task_count} tasks</span>
            </div>
            <p className="text-xs text-sc-muted mt-1 truncate">{p.pattern_description ?? "No description"}</p>
          </div>
          {!["dismissed", "approved", "rejected"].includes(p.status) ? (
            <button onClick={() => dismissMutation.mutate(p.id)} className="text-sc-dim hover:text-red-400 shrink-0" title="Dismiss">
              <Trash2 size={14} />
            </button>
          ) : null}
        </div>
      ))}
    </div>
  )
}

function History() {
  const { data } = useQuery({
    queryKey: ["autoskill", "history"],
    queryFn: () => apiFetch<{ candidates: Candidate[] }>("/v1/autoskill/candidates"),
  })

  const history = (data?.candidates ?? []).filter((c) => c.status === "approved" || c.status === "rejected")
  if (history.length === 0) return <p className="text-xs text-sc-dim py-4">No past decisions.</p>

  return (
    <div className="space-y-2">
      {history.map((c) => (
        <div key={c.id} className="flex items-center gap-3 p-2 rounded border border-sc-border bg-sc-surface/50">
          <StatusBadge status={c.status} />
          <div className="flex-1 min-w-0">
            <span className="text-sm text-sc-text-secondary">{c.name}</span>
            <span className="text-xs text-sc-meta ml-2">{c.slug}</span>
          </div>
          <span className="text-xs text-sc-meta shrink-0">{new Date(c.created_at).toLocaleDateString()}</span>
        </div>
      ))}
    </div>
  )
}

export default function AutoSkill() {
  return (
    <div className="space-y-6 max-w-4xl">
      <div className="flex items-center gap-2">
        <Sparkles size={20} className="text-yellow-400" />
        <h1 className="text-xl font-bold text-white">AutoSkill</h1>
      </div>

      <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
        <h2 className="text-sm font-medium text-yellow-400 mb-3">Pending Review</h2>
        <PendingReview />
      </div>

      <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
        <h2 className="text-sm font-medium text-sc-muted mb-3">Detected Patterns</h2>
        <PatternsList />
      </div>

      <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
        <h2 className="text-sm font-medium text-sc-muted mb-3">History</h2>
        <History />
      </div>
    </div>
  )
}
