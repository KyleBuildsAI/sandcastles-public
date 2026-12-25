import { useState } from "react"
import { useResolveApproval } from "../hooks/useTasks"

interface Approval {
  id: string
  tier: number
  category: string
  summary: string
  pin_required: boolean
}

export default function ApprovalBanner({ approval }: { approval: Approval }) {
  const resolveMut = useResolveApproval()
  const [pin, setPin] = useState("")

  const handleApprove = () => {
    resolveMut.mutate({ id: approval.id, decision: "approved", pin: approval.pin_required ? pin : undefined })
  }

  const handleReject = () => {
    resolveMut.mutate({ id: approval.id, decision: "rejected" })
  }

  return (
    <div className="p-4 rounded-lg border-2 border-yellow-500/50 bg-yellow-500/5">
      <div className="flex items-center gap-2 mb-2">
        <span className="text-yellow-400 font-medium">Approval Required</span>
        <span className="px-2 py-0.5 rounded bg-yellow-500/20 text-yellow-300 text-xs font-medium">Tier {approval.tier}</span>
      </div>
      <p className="text-sm text-sc-text-secondary mb-1">{approval.category}</p>
      <p className="text-sm text-sc-muted mb-3">{approval.summary}</p>

      <div className="flex items-center gap-2">
        {approval.pin_required && (
          <input
            type="password"
            inputMode="numeric"
            placeholder="PIN"
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
            maxLength={6}
            className="w-24 px-3 py-1.5 rounded bg-sc-bg border border-sc-border-strong text-white text-sm text-center"
          />
        )}
        <button onClick={handleApprove} disabled={resolveMut.isPending || (approval.pin_required && pin.length < 4)} className="px-4 py-1.5 rounded bg-green-600 hover:bg-green-700 disabled:opacity-50 text-white text-sm font-medium">Approve</button>
        <button onClick={handleReject} disabled={resolveMut.isPending} className="px-4 py-1.5 rounded bg-red-600/20 hover:bg-red-600/30 text-red-400 text-sm font-medium border border-red-600/30">Reject</button>
      </div>
      {resolveMut.isError && <p className="text-red-400 text-xs mt-2">{(resolveMut.error as Error).message}</p>}
    </div>
  )
}
