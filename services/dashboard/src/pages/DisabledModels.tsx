/**
 * Dedicated /models/disabled page (v1.5.2).
 *
 * The Models page used to render disabled rows inline at the
 * bottom, but that grew unwieldy fast - disabling a few dozen
 * OpenRouter free-tier mirrors pushed the active list off-screen.
 * This page exists as a separate destination reached from a
 * "Disabled models →" button on /models. Re-enabling still
 * requires explicit Approve → Confirm to avoid accidental flips.
 *
 * The provider grouping, search filter, and display columns
 * mirror the active list so the visual language is consistent.
 */
import { useState, useMemo } from "react"
import { Link } from "react-router-dom"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { ArrowLeft, Search } from "../components/lucide"
import { apiFetch } from "../lib/api"

interface ModelInfo {
  id: string; name: string; provider: string; litellm_model: string; tier: string
  capabilities: string[]; context_window: number; input_cost_per_million: number
  output_cost_per_million: number; max_tokens: number; latency_tier: string
  fallback: string | null; enabled: boolean
  release_date: string | null
  is_alias: boolean
  is_free?: boolean
}

interface DashboardResponse {
  models: ModelInfo[]
}

const TIER_COLORS: Record<string, string> = {
  fast: "bg-sc-accent/20 text-sc-accent",
  balanced: "bg-yellow-500/20 text-yellow-400",
  frontier: "bg-purple-500/20 text-purple-400",
}

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  google: "Google Gemini",
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
  lm_studio: "Local LLMs",
}

function blendedCost(input: number, output: number): number {
  return input * 0.75 + output * 0.25
}

function displayModelName(name: string, provider: string): string {
  if (provider !== "openrouter" || !name.startsWith("or-")) return name
  let stripped = name.slice(3)
  const brandPrefixes = ["anthropic-", "openai-", "google-", "deepseek-", "meta-llama-", "qwen-", "mistralai-", "moonshotai-", "x-ai-", "nvidia-", "microsoft-", "cohere-"]
  for (const bp of brandPrefixes) {
    if (stripped.startsWith(bp)) { stripped = stripped.slice(bp.length); break }
  }
  return stripped
}

function fmtReleaseDate(iso: string | null): string {
  if (!iso) return "-"
  const ymd = iso.slice(0, 10)
  const parts = ymd.split("-")
  if (parts.length !== 3) return ymd
  const [y, mo, d] = parts
  return `${mo}-${d}-${y}`
}

function releaseDateToneClass(iso: string | null): string {
  if (!iso) return ""
  const parts = iso.slice(0, 10).split("-").map((s) => parseInt(s, 10))
  if (parts.length !== 3 || parts.some((n) => !isFinite(n))) return ""
  const [y, mo, d] = parts
  const releaseTime = Date.UTC(y, mo - 1, d)
  const sixMonthsAgo = new Date()
  sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6)
  const twelveMonthsAgo = new Date()
  twelveMonthsAgo.setMonth(twelveMonthsAgo.getMonth() - 12)
  if (releaseTime >= sixMonthsAgo.getTime()) return "text-emerald-400"
  if (releaseTime < twelveMonthsAgo.getTime()) return "text-red-400"
  return "text-yellow-400"
}

export default function DisabledModels() {
  const qc = useQueryClient()
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const [filter, setFilter] = useState("")

  const { data, isLoading } = useQuery({
    queryKey: ["models-dashboard"],
    queryFn: () => apiFetch<DashboardResponse>("/v1/models/dashboard"),
  })

  const reenable = useMutation({
    mutationFn: (name: string) =>
      apiFetch(`/v1/models/${encodeURIComponent(name)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: true }),
      }),
    onSuccess: () => {
      // Refresh every model query (dashboard + all selectors) so the newly
      // enabled model appears everywhere it should immediately.
      qc.invalidateQueries({ predicate: (query) => typeof query.queryKey[0] === "string" && (query.queryKey[0] as string).startsWith("models") })
      setConfirmId(null)
    },
  })

  // Permanent removal. The API refuses enabled rows (409), so only
  // rows already sitting on this page can be deleted; the two-step
  // Delete → Confirm mirrors the re-enable flow. Fallback pointers on
  // other models are cleared server-side and surfaced as a warning.
  const deleteModel = useMutation({
    mutationFn: (name: string) =>
      apiFetch<{ deleted: string; warnings: string[] }>(`/v1/models/${encodeURIComponent(name)}`, {
        method: "DELETE",
      }),
    onSuccess: (data) => {
      qc.invalidateQueries({ predicate: (query) => typeof query.queryKey[0] === "string" && (query.queryKey[0] as string).startsWith("models") })
      setConfirmDeleteId(null)
      if (data.warnings.length > 0) {
        window.alert(data.warnings.join("\n"))
      }
    },
    onError: (err) => {
      setConfirmDeleteId(null)
      window.alert(`Delete failed: ${err instanceof Error ? err.message : String(err)}`)
    },
  })

  const disabled = useMemo(() => {
    const all = (data?.models ?? []).filter((m) => !m.enabled && !m.is_alias)
    const f = filter.trim().toLowerCase()
    if (!f) return all
    return all.filter((m) =>
      displayModelName(m.name, m.provider).toLowerCase().includes(f) ||
      m.name.toLowerCase().includes(f) ||
      m.provider.toLowerCase().includes(f) ||
      m.tier.toLowerCase().includes(f),
    )
  }, [data, filter])

  // Bucket by provider so OpenRouter mirrors don't drown the
  // direct-API rows in one undifferentiated wall.
  const byProvider = useMemo(() => {
    const out: Record<string, ModelInfo[]> = {}
    for (const m of disabled) {
      if (!out[m.provider]) out[m.provider] = []
      out[m.provider].push(m)
    }
    return out
  }, [disabled])

  if (isLoading || !data) return <div className="p-8 text-sc-dim animate-pulse">Loading…</div>

  return (
    <div className="max-w-5xl space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <Link to="/models" className="inline-flex items-center gap-1.5 text-xs text-sc-dim hover:text-sc-text-bright">
            <ArrowLeft size={12} /> Models
          </Link>
          <h1 className="text-2xl font-bold text-white mt-1">Disabled models</h1>
          <p className="text-xs text-sc-dim mt-1">
            {disabled.length} disabled · re-enable requires explicit Approve → Confirm · Delete removes the row from the registry permanently.
          </p>
        </div>
        <div className="relative w-64">
          <Search size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-sc-dim" />
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter by name, provider, tier…"
            className="w-full pl-7 pr-2 py-1.5 text-xs rounded bg-sc-surface border border-sc-border-strong text-sc-text-bright placeholder:text-sc-meta focus:outline-none focus:border-sc-dim"
          />
        </div>
      </div>

      {disabled.length === 0 ? (
        <div className="p-8 text-center rounded-lg border border-sc-border bg-sc-surface/40">
          <p className="text-sm text-sc-muted">No disabled models.</p>
          <p className="text-xs text-sc-dim mt-1">Disable a model from the Models page and it'll appear here.</p>
        </div>
      ) : (
        Object.entries(byProvider).map(([provider, rows]) => (
          <div key={provider} className="rounded-lg border border-sc-border bg-sc-surface/40 overflow-hidden">
            <div className="px-4 py-2 border-b border-sc-border bg-sc-surface/60 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-sc-text-bright">{PROVIDER_LABELS[provider] ?? provider}</h2>
              <span className="text-[10px] text-sc-dim">{rows.length} disabled</span>
            </div>
            <div className="divide-y divide-sc-border/60">
              {rows.map((m) => {
                const isConfirming = confirmId === m.id
                const isConfirmingDelete = confirmDeleteId === m.id
                return (
                  <div key={m.id} className="px-4 py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm text-sc-text-bright font-medium break-all min-w-0">{displayModelName(m.name, m.provider)}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-sc-dim mt-0.5">
                        <span className={`shrink-0 px-1.5 py-0.5 rounded capitalize ${TIER_COLORS[m.tier] ?? "bg-sc-border-strong text-sc-text-secondary"}`}>{m.tier}</span>
                        <span>released: <span className={releaseDateToneClass(m.release_date)}>{fmtReleaseDate(m.release_date)}</span></span>
                        {m.provider !== "lm_studio" && (
                          <span>· ${m.input_cost_per_million.toFixed(2)} / ${m.output_cost_per_million.toFixed(2)} per 1M · blended ${blendedCost(m.input_cost_per_million, m.output_cost_per_million).toFixed(2)}</span>
                        )}
                        {m.is_free && <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-medium tracking-wide">Free</span>}
                      </div>
                    </div>
                    <div className="shrink-0">
                      {isConfirming ? (
                        <div className="flex gap-1.5">
                          <button
                            onClick={() => reenable.mutate(m.name)}
                            disabled={reenable.isPending}
                            className="text-[10px] px-2 py-1 rounded bg-emerald-700/40 border border-emerald-700/60 text-emerald-100 hover:bg-emerald-700/60 disabled:opacity-50"
                          >
                            Confirm re-enable
                          </button>
                          <button
                            onClick={() => setConfirmId(null)}
                            className="text-[10px] px-2 py-1 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-secondary hover:bg-sc-border-strong"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : isConfirmingDelete ? (
                        <div className="flex gap-1.5">
                          <button
                            onClick={() => deleteModel.mutate(m.name)}
                            disabled={deleteModel.isPending}
                            className="text-[10px] px-2 py-1 rounded bg-red-900/50 border border-red-700/70 text-red-100 hover:bg-red-900/70 disabled:opacity-50"
                          >
                            {deleteModel.isPending ? "Deleting…" : "Confirm delete"}
                          </button>
                          <button
                            onClick={() => setConfirmDeleteId(null)}
                            className="text-[10px] px-2 py-1 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-secondary hover:bg-sc-border-strong"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div className="flex gap-1.5">
                          <button
                            onClick={() => { setConfirmId(m.id); setConfirmDeleteId(null) }}
                            className="text-[10px] px-2 py-1 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-secondary hover:bg-emerald-700/40 hover:border-emerald-700/60 hover:text-emerald-100 transition-colors"
                          >
                            Approve
                          </button>
                          <button
                            onClick={() => { setConfirmDeleteId(m.id); setConfirmId(null) }}
                            title="Remove this model from the registry permanently. It can come back later as a pending candidate if a provider still offers it."
                            className="text-[10px] px-2 py-1 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-secondary hover:bg-red-900/40 hover:border-red-700/60 hover:text-red-200 transition-colors"
                          >
                            Delete
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        ))
      )}
    </div>
  )
}
