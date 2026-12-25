/**
 * SandyApprovalsBell - pending-approvals indicator for the Sandy
 * overlay's top-right corner. Sandy narrates lines like "2 approvals
 * pending in the dashboard", but the full-screen overlay hides the
 * dashboard's own approval banners - this bell makes them visible and
 * resolvable without leaving the voice session.
 *
 * Polls GET /v1/approvals/pending (30 s); badge shows the count; the
 * dropdown lists each approval with Approve / Reject inline (PIN field
 * shown when the approval requires one), via the same
 * useResolveApproval mutation the task pages use.
 */
import { useState } from "react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { Bell } from "../../components/lucide"
import { apiFetch } from "../../lib/api"
import { useResolveApproval } from "../../hooks/useTasks"

interface PendingApproval {
  id: string
  task_id: string | null
  tier: number
  category: string
  summary: string
  pin_required: boolean
  created_at: string
  /** Synthesizer candidate approvals point at their candidate via
   *  target_kind/target_id and resolve through /v1/synthesizer/*;
   *  subtask approvals (target_kind null) use /v1/approvals/:id. */
  target_kind: string | null
  target_id: string | null
}

const CANDIDATE_ROUTES: Record<string, string> = {
  workflow_candidate: "candidates",
  project_candidate: "project-candidates",
}

function ApprovalRow({ approval, onResolved }: { approval: PendingApproval; onResolved: () => void }) {
  const subtaskMut = useResolveApproval()
  const candidateMut = useMutation({
    mutationFn: (data: { decision: "approved" | "rejected" }) => {
      const base = CANDIDATE_ROUTES[approval.target_kind ?? ""]
      const action = data.decision === "approved" ? "approve" : "reject"
      return apiFetch<Record<string, unknown>>(`/v1/synthesizer/${base}/${approval.target_id}/${action}`, {
        method: "POST",
        body: JSON.stringify(data.decision === "rejected" ? { reason: "rejected from Sandy approvals bell" } : {}),
      })
    },
  })
  const isCandidate = Boolean(approval.target_kind && CANDIDATE_ROUTES[approval.target_kind] && approval.target_id)
  const resolveMut = isCandidate ? candidateMut : subtaskMut
  const [pin, setPin] = useState("")

  const resolve = (decision: "approved" | "rejected") => {
    if (isCandidate) {
      candidateMut.mutate({ decision }, { onSuccess: onResolved })
      return
    }
    subtaskMut.mutate(
      { id: approval.id, decision, pin: approval.pin_required && decision === "approved" ? pin : undefined },
      { onSuccess: onResolved },
    )
  }

  return (
    <div className="px-3 py-2.5 border-b border-sc-border last:border-b-0">
      <div className="flex items-center gap-2 mb-1">
        <span className="px-1.5 py-0.5 rounded bg-yellow-500/20 text-yellow-300 text-[10px] font-medium shrink-0">Tier {approval.tier}</span>
        <span className="text-[11px] text-sc-dim truncate">{approval.category}</span>
      </div>
      <p className="text-xs text-sc-text-secondary mb-2">{approval.summary}</p>
      <div className="flex items-center gap-2">
        {/* PIN applies to subtask (Tier 3) gates only; the synthesizer
            candidate routes don't take one. */}
        {approval.pin_required && !isCandidate ? (
          <input
            type="password"
            inputMode="numeric"
            placeholder="PIN"
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
            maxLength={6}
            className="w-16 px-2 py-1 rounded bg-sc-bg border border-sc-border-strong text-white text-xs text-center"
          />
        ) : null}
        <button
          type="button"
          onClick={() => resolve("approved")}
          disabled={resolveMut.isPending || (approval.pin_required && !isCandidate && pin.length < 4)}
          className="px-2.5 py-1 rounded bg-green-600 hover:bg-green-700 disabled:opacity-50 text-white text-xs font-medium"
        >
          Approve
        </button>
        <button
          type="button"
          onClick={() => resolve("rejected")}
          disabled={resolveMut.isPending}
          className="px-2.5 py-1 rounded bg-red-600/20 hover:bg-red-600/30 text-red-400 text-xs font-medium border border-red-600/30"
        >
          Reject
        </button>
      </div>
      {resolveMut.isError ? (
        <p className="text-red-400 text-[11px] mt-1.5">{(resolveMut.error as Error).message}</p>
      ) : null}
    </div>
  )
}

export default function SandyApprovalsBell() {
  const [open, setOpen] = useState(false)
  const { data, refetch } = useQuery({
    queryKey: ["approvals", "pending"],
    queryFn: () => apiFetch<{ approvals: PendingApproval[] }>("/v1/approvals/pending"),
    refetchInterval: 30_000,
  })
  const approvals = data?.approvals ?? []
  const count = approvals.length

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-label={count > 0 ? `${count} pending approval${count === 1 ? "" : "s"}` : "No pending approvals"}
        aria-haspopup="menu"
        aria-expanded={open}
        title={count > 0 ? `${count} pending approval${count === 1 ? "" : "s"}` : "No pending approvals"}
        className="relative w-10 h-10 flex items-center justify-center rounded-full text-sc-muted hover:text-white hover:bg-sc-hover transition-colors"
      >
        <Bell size={18} />
        {count > 0 ? (
          <span className="absolute top-1 right-1 min-w-[16px] h-[16px] px-1 rounded-full bg-yellow-500 text-black text-[10px] font-bold flex items-center justify-center">
            {count > 9 ? "9+" : count}
          </span>
        ) : null}
      </button>
      {open ? (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div
            role="menu"
            aria-label="Pending approvals"
            className="absolute top-full right-0 mt-2 w-80 max-h-[60vh] overflow-y-auto bg-sc-bg-raised border border-sc-border rounded-xl shadow-lg z-50"
            style={{ pointerEvents: "auto" }}
          >
            <div className="flex items-center gap-2 px-3 py-2 border-b border-sc-border">
              <Bell size={13} className="text-yellow-400" />
              <span className="text-xs font-medium text-white">Pending approvals</span>
              <span className="ml-auto text-[11px] text-sc-dim">{count}</span>
            </div>
            {count === 0 ? (
              <div className="px-3 py-4 text-xs text-sc-dim text-center">Nothing waiting on you.</div>
            ) : (
              approvals.map((a) => <ApprovalRow key={a.id} approval={a} onResolved={() => void refetch()} />)
            )}
          </div>
        </>
      ) : null}
    </div>
  )
}
