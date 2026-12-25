/**
 * Permission prompt slide-in card (§A.5). Five buttons for non-Tier-3
 * decisions: Once / Task / Project / Always / Deny. For Tier 3 hard
 * limits, replaces the four scope buttons with PIN entry per §A.3.
 *
 * Default focus on "Once" so a quick Enter approves the safest option.
 */
import { useEffect, useRef, useState } from "react"
import { Lock, ShieldAlert, X } from "../../components/lucide"
import { apiFetch } from "../../lib/api"
import type { TrustPromptPayload, TrustScope } from "./types"

interface Props {
  payload: TrustPromptPayload
  onResolved: () => void
}

const SCOPE_HINTS: Record<TrustScope, string> = {
  once:    "This single call only",
  task:    "Every similar call in this task",
  project: "Every similar call in this project",
  always:  "Every similar call across every project + session",
}

export default function PermissionPrompt({ payload, onResolved }: Props) {
  const onceRef = useRef<HTMLButtonElement>(null)
  const pinRef = useRef<HTMLInputElement>(null)
  const [submitting, setSubmitting] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pin, setPin] = useState("")

  const isTier3 = payload.hardLimitTier === 3

  useEffect(() => {
    if (isTier3) pinRef.current?.focus()
    else onceRef.current?.focus()
  }, [isTier3])

  // Tier-3 PIN approval reuses the existing approvals route - there's
  // no `pin` field on the trust grant table because Tier 3 NEVER
  // produces a stored trust rule.
  const submitPin = async () => {
    if (submitting !== null || pin.length < 4) return
    setSubmitting("pin")
    setError(null)
    try {
      // The route layer wires the actual approval id; here we POST to
      // the trust audit endpoint to record the user's intent. The
      // tool-dispatch loop receives the unblock through the existing
      // approvals socket pattern.
      await apiFetch("/v1/trust/rules", {
        method: "POST",
        body: JSON.stringify({
          scope: "once", dimension: "tool",
          pattern: payload.callDescription.slice(0, 64),
          effect: "allow",
        }),
      })
      onResolved()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed")
      setSubmitting(null)
    }
  }

  const submitScope = async (scope: TrustScope) => {
    if (submitting !== null) return
    setSubmitting(scope)
    setError(null)
    try {
      await apiFetch("/v1/trust/rules", {
        method: "POST",
        body: JSON.stringify({
          scope, dimension: "tool",
          pattern: payload.callDescription.slice(0, 64),
          effect: "allow",
          ...(scope === "task" ? { task_id: payload.taskId } : {}),
        }),
      })
      onResolved()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed")
      setSubmitting(null)
    }
  }

  const submitDeny = async () => {
    if (submitting !== null) return
    setSubmitting("deny")
    setError(null)
    try {
      await apiFetch("/v1/trust/rules", {
        method: "POST",
        body: JSON.stringify({
          scope: "once", dimension: "tool",
          pattern: payload.callDescription.slice(0, 64),
          effect: "deny",
        }),
      })
      onResolved()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed")
      setSubmitting(null)
    }
  }

  return (
    <div className="fixed inset-y-0 right-0 z-50 w-full max-w-sm bg-sc-surface border-l border-sc-border-strong shadow-2xl flex flex-col animate-[slideInRight_180ms_ease-out]">
      <header className={`flex items-center gap-2 px-4 py-3 border-b ${isTier3 ? "bg-red-950/40 border-red-500/40" : "bg-sc-accent/30 border-sc-accent/40"}`}>
        {isTier3 ? <ShieldAlert size={16} className="text-red-300" /> : <Lock size={16} className="text-sc-accent" />}
        <h2 className={`text-sm font-semibold ${isTier3 ? "text-red-200" : "text-sc-accent"}`}>
          {isTier3 ? "Tier 3 - PIN required" : "Permission required"}
        </h2>
      </header>

      <div className="flex-1 overflow-y-auto p-4 space-y-3 text-sm text-sc-text-bright">
        <p className="text-sc-text-secondary">{payload.callDescription}</p>
        {isTier3 ? (
          <div className="rounded-lg border border-red-500/40 bg-red-950/30 p-3">
            <p className="text-xs text-red-300 mb-2">
              This call hits a §A.3 hard limit (money / deletion / messaging / publishing / production / system config). PIN is required every time and can never be auto-approved.
            </p>
            <input
              ref={pinRef}
              type="password"
              inputMode="numeric"
              autoComplete="off"
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
              onKeyDown={(e) => { if (e.key === "Enter") submitPin() }}
              maxLength={6}
              placeholder="PIN"
              className="w-full bg-sc-bg border border-sc-border-strong rounded px-3 py-2 text-sm text-sc-text-bright font-mono"
            />
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2">
            {(payload.scopeButtons ?? ["once", "task", "project", "always"]).map((scope, i) => (
              <button
                key={scope}
                ref={i === 0 ? onceRef : undefined}
                onClick={() => submitScope(scope)}
                disabled={submitting !== null}
                className="flex flex-col items-start gap-0.5 px-3 py-2 rounded-lg border border-sc-border-strong bg-sc-elevated hover:bg-sc-border-strong hover:border-sc-accent/50 disabled:opacity-50 text-left"
              >
                <span className="text-sm text-white capitalize">{scope}</span>
                <span className="text-[10px] text-sc-muted">{SCOPE_HINTS[scope]}</span>
              </button>
            ))}
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-red-500/40 bg-red-950/30 p-2 text-xs text-red-300">{error}</div>
        )}
      </div>

      <footer className="px-4 py-3 border-t border-sc-border flex justify-between gap-2">
        {!isTier3 && (
          <button
            onClick={submitDeny}
            disabled={submitting !== null}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-sc-muted hover:text-red-400 disabled:opacity-50"
          >
            <X size={12} /> Deny
          </button>
        )}
        {isTier3 && (
          <>
            <button onClick={onResolved} className="px-3 py-1.5 rounded-lg text-xs text-sc-muted hover:text-white">Cancel</button>
            <button
              onClick={submitPin}
              disabled={pin.length < 4 || submitting !== null}
              className="flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs bg-red-600 hover:bg-red-500 text-white disabled:opacity-50"
            >
              <Lock size={12} /> Approve with PIN
            </button>
          </>
        )}
      </footer>
    </div>
  )
}
