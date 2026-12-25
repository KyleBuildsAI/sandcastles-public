/**
 * Step-cap extension panel.
 *
 * Renders when the run hit its step limit (capStopReason === "steps").
 * Pre-fix: the only way to extend was a bundled "Continue (+30
 * steps, +$3)" button buried inside the generic awaiting_input
 * panel - and only in Simple view. Workflow and Kanban had no
 * extension action at all.
 *
 * Now: a dedicated panel appears across Simple / Workflow / Kanban
 * with three quick-pick amounts (+10 / +25 / +50), a custom input,
 * and a Stop button. Clicking any amount POSTs to /input with
 * extend_steps; the runner's effectiveCaps stacks the extension on
 * top of the existing per-run cap. Cost / tokens / elapsed runtime
 * are NOT touched - the cap is the only thing that changes.
 *
 * Backend hard ceiling on per-run max_iterations is 500 (mirrors
 * migration 061's CHECK). The panel disables an option that would
 * push the new effective cap above 500 and shows a friendly hint.
 */
import { useState } from "react"
import { Loader2, Play, X, Zap } from "../../components/lucide"

const HARD_MAX_STEPS = 500
const QUICK_AMOUNTS: ReadonlyArray<number> = [10, 25, 50]

interface Props {
  /** Steps the runner has already executed. */
  currentStep: number
  /** Effective cap before this extension (per-run override + prior extensions). */
  currentCap: number
  /** Suggested extension amount - drives the highlighted quick button.
   *  Defaults to 50 per spec. */
  suggested?: number
  onExtend: (extra: number) => void
  onCancel: () => void
  isExtending?: boolean
  isCancelling?: boolean
}

export function StepExtensionPanel({
  currentStep, currentCap, suggested = 50,
  onExtend, onCancel, isExtending, isCancelling,
}: Props) {
  const [customAmount, setCustomAmount] = useState<string>("")
  const customNum = (() => {
    const n = parseInt(customAmount, 10)
    return Number.isFinite(n) && n > 0 ? n : null
  })()
  const headroom = Math.max(0, HARD_MAX_STEPS - currentCap)
  const customExceedsCap = customNum != null && customCapAfter(currentCap, customNum) > HARD_MAX_STEPS
  const customValid = customNum != null && customNum >= 1 && !customExceedsCap

  return (
    <div className="rounded-2xl border border-amber-500/30 bg-amber-500/5 p-5 ring-1 ring-amber-500/10">
      <div className="flex items-start gap-3 mb-3">
        <span className="inline-flex w-9 h-9 items-center justify-center rounded-xl bg-amber-500/15 ring-1 ring-amber-500/30 shrink-0">
          <Zap size={16} className="text-amber-300" />
        </span>
        <div className="flex-1 min-w-0">
          <h3 className="text-sm font-semibold text-amber-100">Step limit reached</h3>
          <p className="text-xs text-amber-200/80 mt-0.5 leading-relaxed">
            The agent used <span className="font-medium text-amber-100">{currentStep} / {currentCap}</span> steps. Add more to let it continue from where it stopped.
          </p>
          {headroom < 1 && (
            <p className="text-[11px] text-red-300 mt-2">
              Maximum allowed step cap is {HARD_MAX_STEPS}. Cancel the run instead.
            </p>
          )}
        </div>
      </div>

      {headroom > 0 && (
        <>
          {/* Quick amounts. Each disabled when it would push cap > HARD_MAX. */}
          <div className="flex flex-wrap gap-2 mb-3">
            {QUICK_AMOUNTS.map((amount) => {
              const wouldExceed = currentCap + amount > HARD_MAX_STEPS
              const isRecommended = amount === suggested && !wouldExceed
              return (
                <button
                  key={amount}
                  onClick={() => onExtend(amount)}
                  disabled={isExtending || isCancelling || wouldExceed}
                  className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm font-medium transition-colors ${
                    isRecommended
                      ? "bg-amber-500 text-sc-surface hover:bg-amber-400"
                      : "bg-amber-500/15 text-amber-100 border border-amber-500/30 hover:bg-amber-500/25"
                  } disabled:opacity-40 disabled:cursor-not-allowed`}
                  title={wouldExceed ? `Would exceed maximum cap of ${HARD_MAX_STEPS}` : undefined}
                >
                  {isExtending && isRecommended
                    ? <><Loader2 size={13} className="animate-spin" /> Extending…</>
                    : <><Play size={13} /> Add {amount} steps{isRecommended ? " (recommended)" : ""}</>}
                </button>
              )
            })}
          </div>

          {/* Custom amount + Stop */}
          <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-amber-500/15">
            <label className="text-[11px] text-amber-200/80">Custom amount:</label>
            <input
              type="number"
              min={1}
              max={headroom}
              value={customAmount}
              onChange={(e) => setCustomAmount(e.target.value)}
              placeholder={`1-${headroom}`}
              className="w-20 bg-sc-surface border border-amber-500/30 rounded px-2 py-1 text-xs text-amber-100 placeholder:text-amber-500/40"
            />
            <button
              onClick={() => customNum != null && onExtend(customNum)}
              disabled={!customValid || isExtending || isCancelling}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-amber-500/15 text-amber-100 border border-amber-500/30 hover:bg-amber-500/25 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <Play size={11} /> Add custom amount
            </button>
            {customExceedsCap && (
              <span className="text-[10px] text-red-300">
                Max {HARD_MAX_STEPS} total - only {headroom} headroom left.
              </span>
            )}
            <button
              onClick={onCancel}
              disabled={isExtending || isCancelling}
              className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-red-600/10 text-red-300 border border-red-500/30 hover:bg-red-600/20 disabled:opacity-50"
            >
              {isCancelling ? <><Loader2 size={11} className="animate-spin" /> Stopping…</> : <><X size={11} /> Stop run</>}
            </button>
          </div>
        </>
      )}

      {headroom < 1 && (
        <button
          onClick={onCancel}
          disabled={isCancelling}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs bg-red-600/10 text-red-300 border border-red-500/30 hover:bg-red-600/20 disabled:opacity-50"
        >
          {isCancelling ? <><Loader2 size={11} className="animate-spin" /> Stopping…</> : <><X size={11} /> Stop run</>}
        </button>
      )}
    </div>
  )
}

function customCapAfter(currentCap: number, extra: number): number {
  return currentCap + extra
}
