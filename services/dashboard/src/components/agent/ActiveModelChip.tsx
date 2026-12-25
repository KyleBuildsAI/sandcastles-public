/**
 * ActiveModelChip - single source of truth for "which model is doing
 * the thinking" displayed across Simple/Workflow/Kanban/Debug.
 *
 * Reads `requested_model`, `active_model`, `models_used[]`, and
 * `any_fallback_used` from the Run Detail GET payload (fields added
 * by migration 064). Shows:
 *
 *   - active model name (truncated) + provider chip
 *   - "Local" / "API" badge if derivable
 *   - amber "Fallback" pill when the run fell back from the requested
 *     model (and a tooltip explaining what happened)
 *   - "Multiple models used" badge if models_used.length > 1
 *
 * "Model unknown" empty state when the run hasn't recorded any LLM
 * step yet AND has no requested model. The agent_runs.context
 * model_override is filled at run-create time so this is rare.
 */
import { Cpu, Sparkles, AlertTriangle, HardDrive, Cloud } from "../../components/lucide"

interface Props {
  requestedModel?: string | null
  activeModel?: string | null
  modelsUsed?: string[]
  anyFallbackUsed?: boolean
  /** When true, render compact (one row, smaller text) for header chips.
   *  When false, full layout with provider + badges. */
  compact?: boolean
  /** Optional model registry slice for resolving provider + tier; the
   *  component still renders without it (just hides the provider
   *  pill). Pass `data?.models` from the dashboard /v1/models query. */
  models?: Array<{ name: string; provider?: string; tier?: string }>
}

const PROVIDER_LABEL: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  gemini: "Google",
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
  lm_studio: "Local LLM",
  meta: "Meta",
  mistral: "Mistral",
  xai: "xAI",
  cohere: "Cohere",
}

function isLocalProvider(p: string | undefined | null): boolean {
  if (!p) return false
  return p === "lm_studio" || p === "ollama" || p === "local"
}

export function ActiveModelChip({
  requestedModel, activeModel, modelsUsed, anyFallbackUsed, compact, models,
}: Props) {
  const displayModel = activeModel ?? requestedModel ?? null
  if (!displayModel) {
    return (
      <span className="inline-flex items-center gap-1 text-[10px] px-2 py-1 rounded-full bg-sc-elevated/60 text-sc-dim border border-sc-border-strong/60">
        <Cpu size={10} /> Model unknown
      </span>
    )
  }

  const meta = models?.find((m) => m.name === displayModel)
  const providerKey = meta?.provider?.toLowerCase()
  const providerLabel = providerKey ? (PROVIDER_LABEL[providerKey] ?? meta?.provider) : null
  const isLocal = isLocalProvider(providerKey)
  const fellBack = !!anyFallbackUsed
    || (!!requestedModel && !!activeModel && requestedModel !== activeModel)
  const multipleUsed = (modelsUsed?.length ?? 0) > 1

  if (compact) {
    return (
      <span className={`inline-flex items-center gap-1.5 text-[11px] px-2 py-0.5 rounded-full border ${
        fellBack ? "bg-amber-500/10 border-amber-500/30 text-amber-200" : "bg-sc-elevated/60 border-sc-border-strong/60 text-sc-text-bright"
      }`}>
        <Sparkles size={10} className={fellBack ? "text-amber-400" : "text-sc-muted"} />
        <span className="font-medium truncate max-w-[180px]">{displayModel}</span>
        {providerLabel && <span className="text-sc-dim">· {providerLabel}</span>}
        {fellBack && <span className="text-[9px] uppercase tracking-wider">Fallback</span>}
      </span>
    )
  }

  return (
    <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-sc-surface/60 border border-sc-border">
      <span className={`inline-flex w-7 h-7 items-center justify-center rounded-md ring-1 ${
        isLocal ? "bg-emerald-500/10 ring-emerald-500/30" : "bg-sc-accent/10 ring-sc-accent/30"
      }`}>
        {isLocal ? <HardDrive size={13} className="text-emerald-300" /> : <Cloud size={13} className="text-sc-accent" />}
      </span>
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <span className="text-sm font-semibold text-sc-text-strong truncate max-w-[220px]">{displayModel}</span>
          {isLocal ? (
            <span className="text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">Local</span>
          ) : (
            <span className="text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-sc-accent/15 text-sc-accent border border-sc-accent/30">API</span>
          )}
          {fellBack && (
            <span title={requestedModel && activeModel && requestedModel !== activeModel
              ? `Originally requested: ${requestedModel}. Routed to fallback after primary failed.`
              : "Fallback model used after primary failed."}
              className="inline-flex items-center gap-0.5 text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
              <AlertTriangle size={9} /> Fallback
            </span>
          )}
        </div>
        <div className="text-[10px] text-sc-dim mt-0.5">
          {providerLabel ?? "Provider unknown"}
          {multipleUsed && <span className="ml-2 text-sc-muted">· {modelsUsed!.length} models used</span>}
          {requestedModel && activeModel && requestedModel !== activeModel && !multipleUsed && (
            <span className="ml-2 text-sc-muted">· primary: {requestedModel}</span>
          )}
        </div>
      </div>
    </div>
  )
}
