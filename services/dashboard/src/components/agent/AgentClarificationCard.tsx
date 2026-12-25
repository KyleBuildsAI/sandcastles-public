/**
 * Mandatory clarification card.
 *
 * Renders 1-3 multiple-choice questions sourced from the run's
 * `context.clarification_questions` (saved by the runner just before
 * pausing on the awaiting_clarification gate).
 *
 * Two CTAs:
 *   - "Submit answers" - POST /v1/agent-runs/:id/input with the
 *     selected option for each question
 *   - "Use recommended defaults" - same endpoint with a single flag,
 *     server picks each question's recommended option
 *
 * The recommended option for each question is highlighted by default
 * so a user who just wants to keep moving can hit Submit immediately.
 */
import { useMemo, useState } from "react"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { Sparkles, CheckCircle2, Loader2, MessageCircleQuestion, ShieldCheck } from "../../components/lucide"
import { apiFetch } from "../../lib/api"

interface ClarificationOption {
  id: string;
  label: string;
  detail?: string;
  /** When true, picking this option reveals a textarea below it. */
  requires_custom_text?: boolean;
  /** Question-specific placeholder for the textarea. */
  placeholder?: string;
}
interface ClarificationQuestion { key: string; prompt: string; recommended: string; options: ClarificationOption[] }

interface Props {
  runId: string
  questions: ClarificationQuestion[]
  /** Why the choice matters - surfaced beneath the headline. Set by
   *  the runner for in-run assumption pauses (preflight failures,
   *  action-loop recovery). null/undefined falls back to the generic
   *  pre-research blurb. */
  reason?: string | null
  /** True when this card is for an IN-RUN assumption pause rather
   *  than the pre-research gate. Drives the headline + microcopy. */
  inRun?: boolean
  /** Fired the moment any submit/useDefaults/alwaysAllow mutation
   *  starts (synchronously, before the network call returns). The
   *  parent flips its optimistic flag here so blocked/paused
   *  styling clears within the same React tick instead of waiting
   *  on the next 3s poll. */
  onSubmitStart?: () => void
  /** Fired when the in-flight mutation settles. Parent uses
   *  success=false to roll the optimistic flag back so the blocked
   *  card returns and the user can retry. */
  onSubmitSettled?: (success: boolean) => void
}

export function AgentClarificationCard({ runId, questions, reason, inRun, onSubmitStart, onSubmitSettled }: Props) {
  const qc = useQueryClient()
  // Initial selection = the recommended option for each question.
  // The user can flip individual answers; "Use recommended defaults"
  // bypasses the local state entirely on the server side.
  const initial = useMemo(() => {
    const m: Record<string, string> = {}
    for (const q of questions) m[q.key] = q.recommended
    return m
  }, [questions])
  const [selected, setSelected] = useState<Record<string, string>>(initial)
  const [customText, setCustomText] = useState<Record<string, string>>({})

  // Submit is disabled until every selected custom-text option has
  // non-empty trimmed text. The server validates the same rule, but
  // disabling the button up front avoids round-trips on a state
  // that's clearly invalid client-side.
  const customTextValid = useMemo(() => {
    for (const q of questions) {
      const optId = selected[q.key] ?? q.recommended
      const opt = q.options.find((o) => o.id === optId)
      if (opt?.requires_custom_text) {
        const t = (customText[q.key] ?? "").trim()
        if (t.length === 0) return false
      }
    }
    return true
  }, [questions, selected, customText])

  const buildAnswerPayload = () => questions.map((q) => {
    const optId = selected[q.key] ?? q.recommended
    const opt = q.options.find((o) => o.id === optId)
    return {
      question_key: q.key,
      option_id: optId,
      ...(opt?.requires_custom_text && customText[q.key]
        ? { custom_text: customText[q.key].trim() }
        : {}),
    }
  })

  const submit = useMutation({
    mutationFn: () => apiFetch(`/v1/agent-runs/${runId}/input`, {
      method: "POST",
      body: JSON.stringify({ clarification_answers: buildAnswerPayload() }),
    }),
    // onMutate runs synchronously the moment .mutate() is called,
    // BEFORE the request goes out - that's the right hook to flip
    // the parent's optimistic flag so blocked styling clears
    // immediately. onSettled rolls it back on failure so the card
    // returns and the user can retry.
    onMutate: () => { onSubmitStart?.() },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["agent-run", runId] }),
    onSettled: (_data, error) => { onSubmitSettled?.(!error) },
  })

  // v1.5 - "Always allow for this agent session". Submits the same
  // answer payload but with always_allow_session=true. The server
  // records a session-scoped auto-allow rule keyed by the trigger's
  // fingerprint; the runner skips this exact question on next
  // encounter. Only safe action categories (retry/narrow/skip/
  // continue/custom/recommended_default) are eligible - server-side
  // safety filter is the load-bearing check. In-run only.
  const alwaysAllow = useMutation({
    mutationFn: () => apiFetch(`/v1/agent-runs/${runId}/input`, {
      method: "POST",
      body: JSON.stringify({
        clarification_answers: buildAnswerPayload(),
        always_allow_session: true,
      }),
    }),
    onMutate: () => { onSubmitStart?.() },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["agent-run", runId] }),
    onSettled: (_data, error) => { onSubmitSettled?.(!error) },
  })
  const useDefaults = useMutation({
    mutationFn: () => apiFetch(`/v1/agent-runs/${runId}/input`, {
      method: "POST",
      body: JSON.stringify({ use_recommended_defaults: true }),
    }),
    onMutate: () => { onSubmitStart?.() },
    onSuccess: () => qc.invalidateQueries({ queryKey: ["agent-run", runId] }),
    onSettled: (_data, error) => { onSubmitSettled?.(!error) },
  })

  const busy = submit.isPending || useDefaults.isPending || alwaysAllow.isPending

  return (
    <div className="rounded-2xl border border-purple-500/30 bg-gradient-to-br from-purple-500/10 to-sc-accent-hover/5 p-6 ring-1 ring-purple-500/20 shadow-[0_0_50px_-12px_rgba(168,85,247,0.45)]">
      <div className="flex items-center gap-2 text-[10px] uppercase tracking-[0.18em] text-purple-300 mb-2">
        <MessageCircleQuestion size={12} /> {inRun ? "I need one choice before continuing" : "Quick check before research"}
      </div>
      <h2 className="text-lg font-semibold text-white tracking-tight mb-1">
        {inRun ? "Help me decide what to do next" : "Help me pick the right direction"}
      </h2>
      <p className="text-xs text-sc-muted mb-5 leading-relaxed">
        {reason
          ? reason
          : "I've drafted an initial plan. Before I start researching, a few quick choices keep me aligned with what you actually want."}
      </p>

      <ol className="space-y-5 mb-5">
        {questions.map((q, qi) => (
          <li key={q.key}>
            <div className="text-sm text-sc-text-strong font-medium mb-2">
              <span className="text-purple-300 mr-1.5">{qi + 1}.</span>{q.prompt}
            </div>
            <div className="grid gap-1.5">
              {q.options.map((opt) => {
                const isSelected = selected[q.key] === opt.id
                const isRecommended = opt.id === q.recommended
                const isCustom = opt.requires_custom_text === true
                const customNeedsText = isCustom && isSelected && (customText[q.key] ?? "").trim().length === 0
                return (
                  <div key={opt.id}>
                    <button
                      onClick={() => setSelected((prev) => ({ ...prev, [q.key]: opt.id }))}
                      disabled={busy}
                      className={`w-full text-left px-3 py-2 rounded-lg border transition-all flex items-start gap-2.5 ${
                        isSelected
                          ? isCustom
                            ? "bg-sc-accent/15 border-sc-accent/50 text-white"
                            : "bg-purple-500/15 border-purple-400/50 text-white"
                          : "bg-sc-surface/40 border-sc-border text-sc-text-secondary hover:border-sc-border-strong hover:bg-sc-surface/60"
                      } disabled:opacity-50`}
                    >
                      <span className={`mt-0.5 inline-flex w-4 h-4 items-center justify-center rounded-full border text-[9px] font-bold shrink-0 ${
                        isSelected
                          ? isCustom
                            ? "bg-sc-accent text-sc-surface border-sc-accent"
                            : "bg-purple-400 text-sc-surface border-purple-400"
                          : "border-sc-border-strong text-sc-dim"
                      }`}>{opt.id}</span>
                      <span className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-sm font-medium">{opt.label}</span>
                          {isRecommended && (
                            <span className="inline-flex items-center gap-0.5 text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                              <Sparkles size={8} /> Recommended
                            </span>
                          )}
                          {isCustom && (
                            <span className="inline-flex items-center gap-0.5 text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-sc-accent/15 text-sc-accent border border-sc-accent/30">
                              Your words
                            </span>
                          )}
                        </div>
                        {opt.detail && <div className="text-[11px] text-sc-dim mt-0.5 leading-snug">{opt.detail}</div>}
                      </span>
                    </button>
                    {/* Reveal textarea inline beneath the option only
                        when the user picked the custom-text option for
                        this question. Auto-focus on first reveal so
                        the user can start typing immediately. */}
                    {isCustom && isSelected && (
                      <div className="mt-2 ml-7">
                        <textarea
                          value={customText[q.key] ?? ""}
                          onChange={(e) => setCustomText((prev) => ({ ...prev, [q.key]: e.target.value }))}
                          placeholder={opt.placeholder ?? "Type your answer…"}
                          rows={3}
                          autoFocus
                          disabled={busy}
                          className="w-full bg-sc-surface border border-sc-accent/30 rounded-lg px-3 py-2 text-xs text-sc-text-strong placeholder:text-sc-meta focus:outline-none focus:border-sc-accent/60 disabled:opacity-50"
                        />
                        {customNeedsText && (
                          <p className="mt-1 text-[10px] text-amber-300/80">Type your instruction before submitting.</p>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </li>
        ))}
      </ol>

      {/* Inline submit-error. Surfaces when a mutation rejected so
          the user knows the optimistic flip rolled back; the parent
          re-mounts this card on settled-failure. */}
      {(submit.error || useDefaults.error || alwaysAllow.error) && (
        <div className="mb-3 px-3 py-2 rounded-lg bg-red-500/10 border border-red-500/30 text-xs text-red-200">
          Couldn't submit - check your connection and try again.
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-4 border-t border-purple-500/20">
        <button
          onClick={() => submit.mutate()}
          disabled={busy || !customTextValid}
          title={!customTextValid ? "Type your custom answer before submitting" : undefined}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-purple-600 text-white hover:bg-purple-500 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {submit.isPending ? <><Loader2 size={14} className="animate-spin" /> Submitting…</> : <><CheckCircle2 size={14} /> Submit answers</>}
        </button>
        <button
          onClick={() => useDefaults.mutate()}
          disabled={busy}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm bg-sc-elevated border border-sc-border-strong text-sc-text-bright hover:bg-sc-border-strong disabled:opacity-50 transition-colors"
        >
          {useDefaults.isPending ? <><Loader2 size={14} className="animate-spin" /> Resuming…</> : <><Sparkles size={14} /> Use recommended defaults</>}
        </button>

        {/* v1.5 - "Always allow for this agent session". Only offered
            for in-run pauses (the pre-research gate is a one-shot, no
            repeat). Server-side safety filter rejects high-risk
            categories regardless of what the client sends. */}
        {inRun && (
          <button
            onClick={() => alwaysAllow.mutate()}
            disabled={busy || !customTextValid}
            title="Use this same choice automatically if this exact situation happens again during this run."
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm bg-sc-surface/60 border border-emerald-500/30 text-emerald-200 hover:bg-emerald-500/10 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {alwaysAllow.isPending
              ? <><Loader2 size={14} className="animate-spin" /> Saving…</>
              : <><ShieldCheck size={14} /> Always allow for this agent session</>}
          </button>
        )}
        <span className="text-[11px] text-sc-dim ml-auto">
          {inRun ? "Saves your choice for repeats this run only." : "No research runs until you choose."}
        </span>
      </div>

      {(submit.isError || useDefaults.isError) && (
        <div className="mt-3 text-xs text-red-300">
          {((submit.error ?? useDefaults.error) as Error)?.message ?? "Failed to submit. Try again."}
        </div>
      )}
    </div>
  )
}
