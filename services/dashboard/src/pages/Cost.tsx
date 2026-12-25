import { useState, useEffect } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { DollarSign, Cpu } from "../components/lucide"

interface CostData {
  period: string; total_cost: number; total_input_tokens: number; total_output_tokens: number; call_count: number
  by_model: Array<{ model: string; cost: number; calls: number }>
  by_assistant: Array<{ assistant: string; cost: number; calls: number }>
  by_category: Array<{ category: string; cost: number; calls: number }>
  alerts: { daily: { threshold: number; current: number; exceeded: boolean }; monthly: { threshold: number; current: number; exceeded: boolean } }
  /** Local-first routing savings (Prompt 3 / D1 contract). */
  local_first_savings?: { amount: number; local_calls: number; unaudited_local_calls: number }
}

const periods = ["day", "week", "month", "all"] as const

// Always-visible budget bar: edit the daily + monthly budgets inline and Save.
// No expand/collapse. The spend-vs-budget progress bars sit right below.
function BudgetPanel({ alerts, onSaved }: { alerts: CostData["alerts"]; onSaved: () => void }) {
  const [daily, setDaily] = useState(String(alerts.daily.threshold))
  const [monthly, setMonthly] = useState(String(alerts.monthly.threshold))
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setDaily(String(alerts.daily.threshold))
    setMonthly(String(alerts.monthly.threshold))
  }, [alerts])

  const dirty = daily !== String(alerts.daily.threshold) || monthly !== String(alerts.monthly.threshold)

  const handleSave = async () => {
    setSaving(true)
    setError(null)
    try {
      await apiFetch("/v1/cost/budget", {
        method: "POST",
        body: JSON.stringify({ daily: parseFloat(daily), monthly: parseFloat(monthly) }),
      })
      onSaved()
      setSaved(true)
      setTimeout(() => setSaved(false), 1800)
    } catch (e) { setError(e instanceof Error ? e.message : "Couldn't save budget.") }
    finally { setSaving(false) }
  }

  return (
    <div className="p-4 rounded-lg border border-sc-border bg-sc-surface space-y-4">
      {/* The one bar: daily + monthly + save, always visible. */}
      <div className="flex items-end gap-3 flex-wrap">
        <div className="flex-1 min-w-[8rem]">
          <label className="text-xs text-sc-dim mb-1 block">Daily budget ($)</label>
          <input type="number" step="0.01" min="0" value={daily} onChange={(e) => setDaily(e.target.value)}
            className="w-full px-3 py-2 rounded-lg bg-sc-bg border border-sc-border text-white text-sm focus:outline-none focus:ring-1 focus:ring-sc-accent" />
        </div>
        <div className="flex-1 min-w-[8rem]">
          <label className="text-xs text-sc-dim mb-1 block">Monthly budget ($)</label>
          <input type="number" step="1" min="0" value={monthly} onChange={(e) => setMonthly(e.target.value)}
            className="w-full px-3 py-2 rounded-lg bg-sc-bg border border-sc-border text-white text-sm focus:outline-none focus:ring-1 focus:ring-sc-accent" />
        </div>
        <button onClick={handleSave} disabled={saving || !dirty}
          className="px-4 py-2 rounded-lg bg-sc-accent hover:bg-sc-accent-strong disabled:opacity-40 text-white text-sm font-medium whitespace-nowrap">
          {saving ? "Saving..." : saved ? "Saved" : "Save"}
        </button>
      </div>
      {error && <div className="text-xs text-sc-error mt-2">{error}</div>}
      {/* Spend vs budget. */}
      <div className="grid md:grid-cols-2 gap-4">
        {(["daily", "monthly"] as const).map((t) => {
          const a = alerts[t]
          const pct = a.threshold > 0 ? Math.min((a.current / a.threshold) * 100, 100) : 0
          return (
            <div key={t}>
              <div className="flex justify-between text-xs mb-1.5">
                <span className="text-sc-muted capitalize">{t}</span>
                <span className={a.exceeded ? "text-red-400" : "text-sc-text-secondary"}>${a.current.toFixed(4)} / ${a.threshold.toFixed(2)}</span>
              </div>
              <div className="w-full bg-sc-elevated rounded-full h-2">
                <div className={`h-2 rounded-full ${a.exceeded ? "bg-red-500" : pct > 75 ? "bg-yellow-500" : "bg-green-500"}`} style={{ width: `${pct}%` }} />
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export default function Cost() {
  const qc = useQueryClient()
  const [period, setPeriod] = useState<string>("day")
  const { data, isLoading } = useQuery({ queryKey: ["cost", period], queryFn: () => apiFetch<CostData>(`/v1/cost?period=${period}`) })

  return (
    <div className="max-w-4xl space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-white flex items-center gap-2"><DollarSign size={24} /> Cost Tracking</h1>
        <div className="flex gap-1 bg-sc-surface rounded-lg p-1">
          {periods.map((p) => (
            <button key={p} onClick={() => setPeriod(p)} className={`px-3 py-1 rounded text-sm ${period === p ? "bg-sc-accent text-white" : "text-sc-muted hover:text-white"}`}>{p}</button>
          ))}
        </div>
      </div>

      {isLoading ? <p className="text-sc-dim">Loading...</p> : data ? (
        <>
          {/* Total */}
          <div className="p-6 rounded-lg border border-sc-border bg-sc-surface text-center">
            <div className="text-4xl font-bold text-white">${data.total_cost.toFixed(4)}</div>
            <div className="text-sm text-sc-dim mt-1">{data.call_count} calls &middot; {(data.total_input_tokens + data.total_output_tokens).toLocaleString()} tokens</div>
          </div>

          {/* Local routing savings - Prompt 3 / D1 contract.
              Sums cloud_equivalent_cost_usd for calls actually served by
              the local workstation under a local_first rule. Rows whose
              rule had no unavailable_fallback configured are unauditable
              and excluded from the sum (surfaced as a separate count). */}
          {data.local_first_savings && data.local_first_savings.local_calls > 0 && (
            <div className="p-6 rounded-lg border border-emerald-500/40 bg-emerald-950/40">
              <div className="flex items-center gap-3">
                <Cpu size={20} className="text-emerald-400 shrink-0" />
                <div className="flex-1">
                  <div className="text-2xl font-bold text-emerald-300">
                    Local routing saved: ${data.local_first_savings.amount.toFixed(4)} this {period === "all" ? "lifetime" : period}
                  </div>
                  <div className="text-xs text-emerald-300/70 mt-1">
                    {data.local_first_savings.local_calls} calls served by the workstation, priced against each rule's configured cloud fallback.
                    {data.local_first_savings.unaudited_local_calls > 0 && (
                      <> &middot; {data.local_first_savings.unaudited_local_calls} additional local call{data.local_first_savings.unaudited_local_calls === 1 ? "" : "s"} excluded (no fallback configured).</>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Budget: inline daily + monthly + save, always visible. */}
          <div>
            <h2 className="text-sm font-medium text-sc-muted mb-2">Budget</h2>
            <BudgetPanel alerts={data.alerts} onSaved={() => qc.invalidateQueries({ queryKey: ["cost"] })} />
          </div>

          {/* By Model */}
          <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
            <h2 className="text-sm font-medium text-sc-muted mb-3">By Model</h2>
            <table className="w-full text-sm">
              <thead><tr className="text-sc-dim text-xs"><th className="text-left p-2">Model</th><th className="text-right p-2">Calls</th><th className="text-right p-2">Cost</th></tr></thead>
              <tbody>
                {data.by_model.map((m) => (
                  <tr key={m.model} className="border-t border-sc-border">
                    <td className="p-2 text-sc-text-secondary">{m.model}</td>
                    <td className="p-2 text-right text-sc-muted">{m.calls}</td>
                    <td className="p-2 text-right text-sc-text-bright">${m.cost.toFixed(4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* By Category */}
          <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
            <h2 className="text-sm font-medium text-sc-muted mb-3">By Category</h2>
            <table className="w-full text-sm">
              <thead><tr className="text-sc-dim text-xs"><th className="text-left p-2">Category</th><th className="text-right p-2">Calls</th><th className="text-right p-2">Cost</th></tr></thead>
              <tbody>
                {(data.by_category ?? []).map((c) => (
                  <tr key={c.category} className="border-t border-sc-border">
                    <td className="p-2 text-sc-text-secondary">{c.category}</td>
                    <td className="p-2 text-right text-sc-muted">{c.calls}</td>
                    <td className="p-2 text-right text-sc-text-bright">${c.cost.toFixed(4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* By Assistant */}
          <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
            <h2 className="text-sm font-medium text-sc-muted mb-3">By Assistant</h2>
            <table className="w-full text-sm">
              <thead><tr className="text-sc-dim text-xs"><th className="text-left p-2">Assistant</th><th className="text-right p-2">Calls</th><th className="text-right p-2">Cost</th></tr></thead>
              <tbody>
                {data.by_assistant.map((a) => (
                  <tr key={a.assistant} className="border-t border-sc-border">
                    <td className="p-2 text-sc-text-secondary">{a.assistant}</td>
                    <td className="p-2 text-right text-sc-muted">{a.calls}</td>
                    <td className="p-2 text-right text-sc-text-bright">${a.cost.toFixed(4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </div>
  )
}
