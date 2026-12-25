/**
 * Wallet Guard - financial ledger UI for API provider accounts.
 * Four tabs: Overview, Wallets, Reconciliation, Notifications.
 *
 * Reads from /v1/wallets (computed state per row) and
 * /v1/wallet-alerts. Mutations: create, patch, top-up, snapshot,
 * delete; all invalidate the wallets query for instant refresh.
 */
import { useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  Wallet, Plus, AlertTriangle, CheckCircle2, AlertCircle, RefreshCw,
  Trash2, X, DollarSign, TrendingDown, Bell, Pencil,
} from "../components/lucide"

interface WalletState {
  estimated_remaining_usd: number
  confirmed_remaining_usd: number
  effective_remaining_usd: number
  cost_mismatch_usd: number | null
  cost_mismatch_pct: number | null
  runway_days: number | null
  status: "healthy" | "warning" | "low" | "critical" | "unknown"
  reconciliation_hint: string | null
}

interface WalletInfo {
  id: string
  provider_name: string
  account_label: string
  starting_balance_usd: number
  warning_threshold_usd: number
  low_threshold_usd: number
  critical_threshold_usd: number
  auto_pause_enabled: boolean
  is_active: boolean
  last_synced_at: string | null
  total_topups_usd: number
  estimated_spend_usd: number
  provider_reported_spend_usd: number | null
  provider_snapshot_period_end: string | null
  provider_snapshot_source: string | null
  avg_daily_spend_7d_usd: number | null
  state: WalletState
}

interface AlertRow {
  id: string; severity: "info" | "warning" | "low" | "critical" | "error"
  title: string; message: string; is_read: boolean; created_at: string
  provider_name: string | null; account_label: string | null
}

const STATUS_TONE: Record<WalletState["status"], { bg: string; text: string; border: string; label: string; icon: typeof CheckCircle2 }> = {
  healthy:  { bg: "bg-emerald-500/10", text: "text-emerald-300", border: "border-emerald-500/30", label: "Healthy",  icon: CheckCircle2 },
  warning:  { bg: "bg-amber-500/10",   text: "text-amber-300",   border: "border-amber-500/30",   label: "Warning",  icon: AlertCircle },
  low:      { bg: "bg-orange-500/10",  text: "text-orange-300",  border: "border-orange-500/30",  label: "Low",      icon: AlertTriangle },
  critical: { bg: "bg-red-500/10",     text: "text-red-300",     border: "border-red-500/30",     label: "Critical", icon: AlertTriangle },
  unknown:  { bg: "bg-sc-border-strong/30",    text: "text-sc-muted",    border: "border-sc-border-strong",       label: "Unknown",  icon: AlertCircle },
}

type Tab = "overview" | "wallets" | "reconciliation" | "notifications"

export default function WalletGuard() {
  const qc = useQueryClient()
  const [tab, setTab] = useState<Tab>("overview")
  const [createOpen, setCreateOpen] = useState(false)
  const [editTarget, setEditTarget] = useState<WalletInfo | null>(null)
  const [topupTarget, setTopupTarget] = useState<WalletInfo | null>(null)
  const [snapshotTarget, setSnapshotTarget] = useState<WalletInfo | null>(null)

  const { data, refetch, isLoading } = useQuery({
    queryKey: ["wallets"],
    queryFn: () => apiFetch<{ wallets: WalletInfo[]; unread_alert_count: number }>("/v1/wallets"),
    refetchInterval: 60_000,
  })
  const { data: alertsData, refetch: refetchAlerts } = useQuery({
    queryKey: ["wallet-alerts-page"],
    queryFn: () => apiFetch<{ alerts: AlertRow[]; unread_count: number }>("/v1/wallet-alerts?limit=200"),
    refetchInterval: 30_000,
  })
  const wallets = data?.wallets ?? []
  const alerts = alertsData?.alerts ?? []

  const [flash, setFlash] = useState<string | null>(null)
  const reconcileMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/wallets/${id}/reconcile`, { method: "POST" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["wallets"] }); refetchAlerts()
      setFlash("Reconciled with the latest provider snapshot."); setTimeout(() => setFlash(null), 2500)
    },
    onError: (e) => { setFlash(e instanceof Error ? e.message : "Reconcile failed."); setTimeout(() => setFlash(null), 3500) },
  })
  const deleteMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/wallets/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["wallets"] }),
  })

  const totals = wallets.reduce(
    (acc, w) => {
      acc.remaining += w.state.effective_remaining_usd
      acc.dailyBurn += w.avg_daily_spend_7d_usd ?? 0
      if (w.state.status === "critical") acc.critical++
      if (w.state.status === "low") acc.low++
      return acc
    },
    { remaining: 0, dailyBurn: 0, critical: 0, low: 0 },
  )

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-white flex items-center gap-2">
            <Wallet size={22} /> Wallet Guard
          </h1>
          <p className="text-sm text-sc-dim mt-0.5">
            Financial ledger for your API provider accounts. Manual balances + Sandcastles' estimated spend +
            provider-reported snapshots, with thresholds, runway projections, and auto-pause.
          </p>
        </div>
        {flash && (
          <div className="fixed bottom-4 right-4 z-50 px-4 py-2 rounded-lg bg-sc-elevated border border-sc-border-strong text-sm text-sc-text-bright shadow-lg">{flash}</div>
        )}
        <div className="flex items-center gap-2">
          <button
            onClick={() => refetch()}
            className="text-xs px-3 py-1.5 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-bright hover:bg-sc-border-strong inline-flex items-center gap-1.5"
            disabled={isLoading}
          >
            <RefreshCw size={11} className={isLoading ? "animate-spin" : ""} /> Refresh
          </button>
          <button
            onClick={() => setCreateOpen(true)}
            className="text-xs px-3 py-1.5 rounded bg-sc-sand text-sc-bg font-medium hover:brightness-110 inline-flex items-center gap-1.5"
          >
            <Plus size={11} /> New wallet
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 border-b border-sc-border">
        {([
          ["overview",        "Overview"],
          ["wallets",         "Wallets"],
          ["reconciliation",  "Usage Reconciliation"],
          ["notifications",   "Notifications"],
        ] as const).map(([k, label]) => (
          <button
            key={k}
            onClick={() => setTab(k)}
            className={`px-3 py-2 text-sm transition-colors border-b-2 -mb-px ${
              tab === k
                ? "border-sc-sand text-white font-medium"
                : "border-transparent text-sc-muted hover:text-sc-text-bright"
            }`}
          >
            {label}
            {k === "notifications" && (alertsData?.unread_count ?? 0) > 0 && (
              <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-red-500 text-white text-[10px]">{alertsData?.unread_count}</span>
            )}
          </button>
        ))}
      </div>

      {/* OVERVIEW */}
      {tab === "overview" && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <SummaryTile icon={<DollarSign size={14} />} label="Total remaining" value={`$${totals.remaining.toFixed(2)}`} tone="default" />
            <SummaryTile icon={<TrendingDown size={14} />} label="Daily burn (7d avg)" value={`$${totals.dailyBurn.toFixed(2)}/day`} tone="default" />
            <SummaryTile icon={<AlertTriangle size={14} />} label="Wallets needing attention" value={`${totals.critical} critical · ${totals.low} low`} tone={totals.critical > 0 ? "red" : totals.low > 0 ? "amber" : "default"} />
          </div>

          {wallets.length === 0 ? (
            <EmptyState onCreate={() => setCreateOpen(true)} />
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
              {wallets.map((w) => (
                <WalletCard
                  key={w.id} wallet={w}
                  onTopup={() => setTopupTarget(w)}
                  onEdit={() => setEditTarget(w)}
                  onSnapshot={() => setSnapshotTarget(w)}
                  onReconcile={() => reconcileMut.mutate(w.id)}
                  onDelete={() => { if (confirm(`Delete wallet "${w.account_label}"? Top-ups and alerts will also be deleted.`)) deleteMut.mutate(w.id) }}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* WALLETS */}
      {tab === "wallets" && (
        <div>
          {wallets.length === 0 ? (
            <EmptyState onCreate={() => setCreateOpen(true)} />
          ) : (
            <div className="rounded-xl border border-sc-border overflow-x-auto">
              <table className="w-full min-w-[640px] text-sm">
                <thead className="bg-sc-surface/60 text-xs text-sc-dim uppercase tracking-wide">
                  <tr>
                    <th className="px-3 py-2 text-left">Provider · Label</th>
                    <th className="px-3 py-2 text-right">Remaining</th>
                    <th className="px-3 py-2 text-right">Daily Burn</th>
                    <th className="px-3 py-2 text-right">Runway</th>
                    <th className="px-3 py-2 text-left">Status</th>
                    <th className="px-3 py-2 text-left">Auto-pause</th>
                    <th className="px-3 py-2"></th>
                  </tr>
                </thead>
                <tbody>
                  {wallets.map((w) => (
                    <tr key={w.id} className="border-t border-sc-border hover:bg-sc-surface/30">
                      <td className="px-3 py-2.5">
                        <div className="text-sc-text-bright">{w.account_label}</div>
                        <div className="text-xs text-sc-dim">{w.provider_name}</div>
                      </td>
                      <td className="px-3 py-2.5 text-right tabular-nums">${w.state.effective_remaining_usd.toFixed(2)}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{w.avg_daily_spend_7d_usd != null ? `$${w.avg_daily_spend_7d_usd.toFixed(2)}` : "-"}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums">{w.state.runway_days == null ? "-" : w.state.runway_days <= 0 ? <span className="text-red-400">Depleted</span> : `${w.state.runway_days.toFixed(1)}d`}</td>
                      <td className="px-3 py-2.5"><StatusBadge status={w.state.status} /></td>
                      <td className="px-3 py-2.5 text-xs">{w.auto_pause_enabled ? <span className="text-sc-sand">on</span> : <span className="text-sc-dim">off</span>}</td>
                      <td className="px-3 py-2.5 text-right">
                        <button onClick={() => setTopupTarget(w)} className="text-xs px-2 py-1 mr-1 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright">Add Funds</button>
                        <button onClick={() => setEditTarget(w)} className="text-xs px-2 py-1 mr-1 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright"><Pencil size={11} /></button>
                        <button onClick={() => { if (confirm(`Delete "${w.account_label}"?`)) deleteMut.mutate(w.id) }} className="text-xs px-2 py-1 rounded bg-sc-elevated hover:bg-red-500/20 text-sc-muted hover:text-red-300"><Trash2 size={11} /></button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* RECONCILIATION */}
      {tab === "reconciliation" && (
        <div className="rounded-xl border border-sc-border overflow-x-auto">
          <table className="w-full min-w-[760px] text-sm">
            <thead className="bg-sc-surface/60 text-xs text-sc-dim uppercase tracking-wide">
              <tr>
                <th className="px-3 py-2 text-left">Provider</th>
                <th className="px-3 py-2 text-right">Estimated</th>
                <th className="px-3 py-2 text-right">Provider</th>
                <th className="px-3 py-2 text-right">Difference</th>
                <th className="px-3 py-2 text-right">% Diff</th>
                <th className="px-3 py-2 text-right">Remaining</th>
                <th className="px-3 py-2 text-left">Status</th>
                <th className="px-3 py-2"></th>
              </tr>
            </thead>
            <tbody>
              {wallets.map((w) => (
                <tr key={w.id} className="border-t border-sc-border">
                  <td className="px-3 py-2.5">
                    <div className="text-sc-text-bright">{w.provider_name}</div>
                    <div className="text-xs text-sc-dim">{w.account_label}</div>
                  </td>
                  <td className="px-3 py-2.5 text-right tabular-nums">${w.estimated_spend_usd.toFixed(2)}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{w.provider_reported_spend_usd != null ? `$${w.provider_reported_spend_usd.toFixed(2)}` : <span className="text-sc-meta">-</span>}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{w.state.cost_mismatch_usd != null ? `$${w.state.cost_mismatch_usd.toFixed(2)}` : "-"}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">{w.state.cost_mismatch_pct != null ? `${(w.state.cost_mismatch_pct * 100).toFixed(1)}%` : "-"}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">${w.state.effective_remaining_usd.toFixed(2)}</td>
                  <td className="px-3 py-2.5">
                    {w.state.reconciliation_hint
                      ? <span className="text-amber-300 text-xs">Mismatch ≥5%</span>
                      : w.provider_reported_spend_usd != null
                        ? <span className="text-emerald-300 text-xs">In sync</span>
                        : <span className="text-sc-dim text-xs">No provider data</span>}
                  </td>
                  <td className="px-3 py-2.5 text-right">
                    <button onClick={() => setSnapshotTarget(w)} className="text-xs px-2 py-1 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright">Push snapshot</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {wallets.some((w) => w.state.reconciliation_hint) && (
            <div className="border-t border-sc-border p-3 space-y-2 bg-sc-surface/30">
              {wallets.filter((w) => w.state.reconciliation_hint).map((w) => (
                <div key={w.id} className="text-xs text-amber-200/90 leading-relaxed">
                  <span className="font-medium">{w.provider_name} · {w.account_label}:</span> {w.state.reconciliation_hint}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* NOTIFICATIONS */}
      {tab === "notifications" && (
        <NotificationsTab alerts={alerts} refetch={refetchAlerts} />
      )}

      {/* DIALOGS */}
      {createOpen && <CreateWalletDialog onClose={() => setCreateOpen(false)} onCreated={() => { setCreateOpen(false); qc.invalidateQueries({ queryKey: ["wallets"] }) }} />}
      {topupTarget && <TopupDialog wallet={topupTarget} onClose={() => setTopupTarget(null)} onSaved={() => { setTopupTarget(null); qc.invalidateQueries({ queryKey: ["wallets"] }) }} />}
      {snapshotTarget && <SnapshotDialog wallet={snapshotTarget} onClose={() => setSnapshotTarget(null)} onSaved={() => { setSnapshotTarget(null); qc.invalidateQueries({ queryKey: ["wallets"] }); refetchAlerts() }} />}
      {editTarget && <EditWalletDialog wallet={editTarget} onClose={() => setEditTarget(null)} onSaved={() => { setEditTarget(null); qc.invalidateQueries({ queryKey: ["wallets"] }) }} />}
    </div>
  )
}

function SummaryTile({ icon, label, value, tone }: { icon: React.ReactNode; label: string; value: string; tone: "default" | "amber" | "red" }) {
  const cls = tone === "red" ? "border-red-500/30 bg-red-500/5" : tone === "amber" ? "border-amber-500/30 bg-amber-500/5" : "border-sc-border bg-sc-surface/40"
  const labelCls = tone === "red" ? "text-red-300" : tone === "amber" ? "text-amber-300" : "text-sc-dim"
  return (
    <div className={`rounded-xl border ${cls} p-3`}>
      <div className={`text-[10px] uppercase tracking-wide flex items-center gap-1.5 ${labelCls}`}>{icon} {label}</div>
      <div className="text-xl font-semibold text-white mt-1 tabular-nums">{value}</div>
    </div>
  )
}

function StatusBadge({ status }: { status: WalletState["status"] }) {
  const t = STATUS_TONE[status]
  const Icon = t.icon
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs ${t.bg} ${t.text} ${t.border} border`}>
      <Icon size={10} /> {t.label}
    </span>
  )
}

function WalletCard({ wallet: w, onTopup, onEdit, onSnapshot, onReconcile, onDelete }: {
  wallet: WalletInfo; onTopup: () => void; onEdit: () => void; onSnapshot: () => void; onReconcile: () => void; onDelete: () => void
}) {
  const t = STATUS_TONE[w.state.status]
  return (
    <div className={`rounded-xl border ${t.border} ${t.bg} p-4`}>
      <div className="flex items-start justify-between gap-2 mb-2">
        <div className="min-w-0 flex-1">
          <div className="text-xs text-sc-dim uppercase tracking-wide">{w.provider_name}</div>
          <div className="text-sm font-medium text-white truncate">{w.account_label}</div>
        </div>
        <StatusBadge status={w.state.status} />
      </div>
      <div className="flex items-baseline gap-1 mb-3">
        <span className="text-2xl font-semibold text-white tabular-nums">${w.state.effective_remaining_usd.toFixed(2)}</span>
        <span className="text-xs text-sc-dim">remaining</span>
      </div>
      <div className="grid grid-cols-2 gap-2 text-xs">
        <div>
          <div className="text-[10px] text-sc-dim uppercase">Daily burn</div>
          <div className="text-sc-text-bright tabular-nums">{w.avg_daily_spend_7d_usd != null ? `$${w.avg_daily_spend_7d_usd.toFixed(2)}/d` : "-"}</div>
        </div>
        <div>
          <div className="text-[10px] text-sc-dim uppercase">Runway</div>
          <div className="text-sc-text-bright tabular-nums">{w.state.runway_days != null ? `${w.state.runway_days.toFixed(1)} days` : "-"}</div>
        </div>
      </div>
      {w.state.reconciliation_hint && (
        <div className="mt-2 text-[11px] text-amber-200/90 leading-snug bg-amber-500/5 border border-amber-500/20 rounded p-2">
          <AlertTriangle size={10} className="inline mr-1" />{w.state.reconciliation_hint}
        </div>
      )}
      <div className="mt-3 flex flex-wrap gap-1.5">
        <button onClick={onTopup} className="text-xs px-2.5 py-1 rounded bg-sc-sand text-sc-bg font-medium hover:brightness-110 inline-flex items-center gap-1"><Plus size={10} /> Add Funds</button>
        <button onClick={onReconcile} className="text-xs px-2.5 py-1 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright inline-flex items-center gap-1"><RefreshCw size={10} /> Reconcile</button>
        <button onClick={onSnapshot} className="text-xs px-2.5 py-1 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright">Snapshot</button>
        <button onClick={onEdit} className="text-xs px-2.5 py-1 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright"><Pencil size={10} /></button>
        <button onClick={onDelete} className="text-xs px-2.5 py-1 rounded bg-sc-elevated hover:bg-red-500/20 text-sc-muted hover:text-red-300 ml-auto"><Trash2 size={10} /></button>
      </div>
    </div>
  )
}

function EmptyState({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="rounded-xl border border-dashed border-sc-border-strong bg-sc-surface/30 p-10 text-center">
      <Wallet size={32} className="mx-auto text-sc-meta mb-2" />
      <p className="text-sm text-sc-text-secondary font-medium">No wallets yet</p>
      <p className="text-xs text-sc-dim mt-1 max-w-md mx-auto">Add a wallet for each API provider account you fund (OpenAI, Anthropic, OpenRouter, etc). Sandcastles tracks estimated spend against the balance and warns you before you run out.</p>
      <button onClick={onCreate} className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs bg-sc-sand text-sc-bg font-medium"><Plus size={11} /> Create your first wallet</button>
    </div>
  )
}

function NotificationsTab({ alerts, refetch }: { alerts: AlertRow[]; refetch: () => void }) {
  const markRead = async (id: string) => { try { await apiFetch(`/v1/wallet-alerts/${id}/read`, { method: "PATCH" }); refetch() } catch { /* ignore */ } }
  const markAllRead = async () => { try { await apiFetch(`/v1/wallet-alerts/mark-all-read`, { method: "POST" }); refetch() } catch { /* ignore */ } }
  const clearRead = async () => { try { await apiFetch(`/v1/wallet-alerts/clear`, { method: "POST" }); refetch() } catch { /* ignore */ } }

  if (alerts.length === 0) {
    return (
      <div className="rounded-xl border border-sc-border p-10 text-center">
        <Bell size={28} className="mx-auto text-sc-meta mb-2" />
        <p className="text-sm text-sc-text-secondary font-medium">No notifications</p>
        <p className="text-xs text-sc-dim mt-1">Wallet Guard fires alerts here when a wallet drops below a threshold, the runway projects within 3 days, or a reconciliation mismatch appears.</p>
      </div>
    )
  }
  const tone: Record<AlertRow["severity"], string> = { info: "text-sc-accent", warning: "text-amber-300", low: "text-orange-300", critical: "text-red-300", error: "text-red-400" }

  return (
    <div className="rounded-xl border border-sc-border overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-2 border-b border-sc-border bg-sc-surface/40">
        <span className="text-sm text-sc-text-bright">{alerts.length} alert{alerts.length === 1 ? "" : "s"}</span>
        <div className="ml-auto flex gap-1">
          <button onClick={markAllRead} className="text-xs px-2 py-1 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright">Mark all read</button>
          <button onClick={clearRead} className="text-xs px-2 py-1 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright">Clear read</button>
        </div>
      </div>
      <div className="divide-y divide-sc-border/60">
        {alerts.map((a) => (
          <div key={a.id} className={`px-3 py-3 ${a.is_read ? "opacity-60" : ""}`}>
            <div className="flex items-start gap-2">
              <div className={`mt-1 w-1.5 h-1.5 rounded-full shrink-0 ${a.is_read ? "bg-sc-border-strong" : "bg-red-400"}`} />
              <div className="flex-1 min-w-0">
                <div className={`text-sm font-medium ${tone[a.severity]}`}>{a.title}</div>
                <div className="text-xs text-sc-text-secondary mt-0.5 leading-relaxed">{a.message}</div>
                <div className="text-[10px] text-sc-dim mt-1">Wallet Guard · {new Date(a.created_at).toLocaleString()}</div>
              </div>
              {!a.is_read && (
                <button onClick={() => markRead(a.id)} className="text-xs px-2 py-1 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-bright">Mark read</button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

// ── Dialogs ─────────────────────────────────────────────────────────────────

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl w-full max-w-md" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-sc-border">
          <h2 className="text-sm font-semibold text-white">{title}</h2>
          <button onClick={onClose} className="text-sc-dim hover:text-sc-text-bright"><X size={16} /></button>
        </div>
        <div className="p-4">{children}</div>
      </div>
    </div>
  )
}

function CreateWalletDialog({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [provider, setProvider] = useState("anthropic")
  const [label, setLabel] = useState("")
  const [starting, setStarting] = useState(50)
  const [warn, setWarn] = useState(10)
  const [low, setLow] = useState(5)
  const [crit, setCrit] = useState(1)
  const [autoPause, setAutoPause] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mut = useMutation({
    mutationFn: () => apiFetch(`/v1/wallets`, { method: "POST", body: JSON.stringify({
      provider_name: provider.trim(), account_label: label.trim(),
      starting_balance_usd: starting, warning_threshold_usd: warn,
      low_threshold_usd: low, critical_threshold_usd: crit,
      auto_pause_enabled: autoPause,
    })}),
    onSuccess: onCreated,
    onError: (e: Error) => setError(e.message),
  })
  return (
    <Modal title="New wallet" onClose={onClose}>
      <div className="space-y-3 text-sm">
        <Field label="Provider"><input value={provider} onChange={(e) => setProvider(e.target.value)} placeholder="anthropic, openai, openrouter…" className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright" /></Field>
        <Field label="Account label"><input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="main, backup, work…" className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright" /></Field>
        <Field label="Starting balance ($USD)"><input type="number" value={starting} onChange={(e) => setStarting(parseFloat(e.target.value) || 0)} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright tabular-nums" /></Field>
        <div className="grid grid-cols-3 gap-2">
          <Field label="Warning"><input type="number" value={warn} onChange={(e) => setWarn(parseFloat(e.target.value) || 0)} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright tabular-nums" /></Field>
          <Field label="Low"><input type="number" value={low} onChange={(e) => setLow(parseFloat(e.target.value) || 0)} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright tabular-nums" /></Field>
          <Field label="Critical"><input type="number" value={crit} onChange={(e) => setCrit(parseFloat(e.target.value) || 0)} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright tabular-nums" /></Field>
        </div>
        <label className="flex items-center gap-2 text-xs text-sc-text-secondary"><input type="checkbox" checked={autoPause} onChange={(e) => setAutoPause(e.target.checked)} /> Auto-pause when wallet is critical (block new tasks for this provider)</label>
        {error && <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded p-2">{error}</div>}
        <div className="flex justify-end gap-2 pt-2">
          <button onClick={onClose} className="text-xs px-3 py-1.5 rounded bg-sc-elevated text-sc-text-bright">Cancel</button>
          <button onClick={() => mut.mutate()} disabled={!provider.trim() || !label.trim() || mut.isPending} className="text-xs px-3 py-1.5 rounded bg-sc-sand text-sc-bg font-medium disabled:opacity-50">{mut.isPending ? "Creating…" : "Create wallet"}</button>
        </div>
      </div>
    </Modal>
  )
}

function TopupDialog({ wallet, onClose, onSaved }: { wallet: WalletInfo; onClose: () => void; onSaved: () => void }) {
  const [amount, setAmount] = useState(20)
  const [note, setNote] = useState("")
  const [error, setError] = useState<string | null>(null)
  const mut = useMutation({
    mutationFn: () => apiFetch(`/v1/wallets/${wallet.id}/topups`, { method: "POST", body: JSON.stringify({ amount_usd: amount, note: note.trim() || null }) }),
    onSuccess: onSaved,
    onError: (e: Error) => setError(e.message),
  })
  return (
    <Modal title={`Add Funds - ${wallet.account_label}`} onClose={onClose}>
      <div className="space-y-3 text-sm">
        <Field label="Amount ($USD)"><input type="number" autoFocus value={amount} onChange={(e) => setAmount(parseFloat(e.target.value) || 0)} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright tabular-nums" /></Field>
        <Field label="Note (optional)"><input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Top-up after payment, prepaid credit…" className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright" /></Field>
        {error && <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded p-2">{error}</div>}
        <div className="flex justify-end gap-2 pt-2">
          <button onClick={onClose} className="text-xs px-3 py-1.5 rounded bg-sc-elevated text-sc-text-bright">Cancel</button>
          <button onClick={() => mut.mutate()} disabled={amount <= 0 || mut.isPending} className="text-xs px-3 py-1.5 rounded bg-sc-sand text-sc-bg font-medium disabled:opacity-50">{mut.isPending ? "Saving…" : `Add $${amount.toFixed(2)}`}</button>
        </div>
      </div>
    </Modal>
  )
}

function SnapshotDialog({ wallet, onClose, onSaved }: { wallet: WalletInfo; onClose: () => void; onSaved: () => void }) {
  const [cost, setCost] = useState(0)
  const [start, setStart] = useState(() => new Date(Date.now() - 30 * 86400_000).toISOString().slice(0, 10))
  const [end, setEnd] = useState(() => new Date().toISOString().slice(0, 10))
  const [error, setError] = useState<string | null>(null)
  const mut = useMutation({
    mutationFn: () => apiFetch(`/v1/wallets/${wallet.id}/snapshots`, { method: "POST", body: JSON.stringify({
      provider_reported_cost_usd: cost, period_start: new Date(start).toISOString(), period_end: new Date(end).toISOString(),
      source: "manual",
    }) }),
    onSuccess: onSaved,
    onError: (e: Error) => setError(e.message),
  })
  return (
    <Modal title={`Push Provider Snapshot - ${wallet.account_label}`} onClose={onClose}>
      <div className="space-y-3 text-sm">
        <p className="text-xs text-sc-muted">Enter the spend the provider's billing dashboard reports for the period below. Sandcastles will reconcile against its own estimated spend and flag mismatches ≥5%.</p>
        <Field label="Provider-reported cost ($USD)"><input type="number" autoFocus value={cost} onChange={(e) => setCost(parseFloat(e.target.value) || 0)} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright tabular-nums" /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="Period start"><input type="date" value={start} onChange={(e) => setStart(e.target.value)} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright" /></Field>
          <Field label="Period end"><input type="date" value={end} onChange={(e) => setEnd(e.target.value)} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright" /></Field>
        </div>
        {error && <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded p-2">{error}</div>}
        <div className="flex justify-end gap-2 pt-2">
          <button onClick={onClose} className="text-xs px-3 py-1.5 rounded bg-sc-elevated text-sc-text-bright">Cancel</button>
          <button onClick={() => mut.mutate()} disabled={cost < 0 || mut.isPending} className="text-xs px-3 py-1.5 rounded bg-sc-sand text-sc-bg font-medium disabled:opacity-50">{mut.isPending ? "Saving…" : "Save snapshot"}</button>
        </div>
      </div>
    </Modal>
  )
}

function EditWalletDialog({ wallet, onClose, onSaved }: { wallet: WalletInfo; onClose: () => void; onSaved: () => void }) {
  const [label, setLabel] = useState(wallet.account_label)
  const [warn, setWarn] = useState(wallet.warning_threshold_usd)
  const [low, setLow] = useState(wallet.low_threshold_usd)
  const [crit, setCrit] = useState(wallet.critical_threshold_usd)
  const [autoPause, setAutoPause] = useState(wallet.auto_pause_enabled)
  const [active, setActive] = useState(wallet.is_active)
  const [error, setError] = useState<string | null>(null)
  const mut = useMutation({
    mutationFn: () => apiFetch(`/v1/wallets/${wallet.id}`, { method: "PATCH", body: JSON.stringify({
      account_label: label.trim(), warning_threshold_usd: warn, low_threshold_usd: low,
      critical_threshold_usd: crit, auto_pause_enabled: autoPause, is_active: active,
    }) }),
    onSuccess: onSaved,
    onError: (e: Error) => setError(e.message),
  })
  return (
    <Modal title={`Edit - ${wallet.provider_name}`} onClose={onClose}>
      <div className="space-y-3 text-sm">
        <Field label="Label"><input value={label} onChange={(e) => setLabel(e.target.value)} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright" /></Field>
        <div className="grid grid-cols-3 gap-2">
          <Field label="Warning"><input type="number" value={warn} onChange={(e) => setWarn(parseFloat(e.target.value) || 0)} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright tabular-nums" /></Field>
          <Field label="Low"><input type="number" value={low} onChange={(e) => setLow(parseFloat(e.target.value) || 0)} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright tabular-nums" /></Field>
          <Field label="Critical"><input type="number" value={crit} onChange={(e) => setCrit(parseFloat(e.target.value) || 0)} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright tabular-nums" /></Field>
        </div>
        <label className="flex items-center gap-2 text-xs text-sc-text-secondary"><input type="checkbox" checked={autoPause} onChange={(e) => setAutoPause(e.target.checked)} /> Auto-pause new tasks for this provider when wallet is critical</label>
        <label className="flex items-center gap-2 text-xs text-sc-text-secondary"><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Active</label>
        {error && <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded p-2">{error}</div>}
        <div className="flex justify-end gap-2 pt-2">
          <button onClick={onClose} className="text-xs px-3 py-1.5 rounded bg-sc-elevated text-sc-text-bright">Cancel</button>
          <button onClick={() => mut.mutate()} disabled={mut.isPending} className="text-xs px-3 py-1.5 rounded bg-sc-sand text-sc-bg font-medium disabled:opacity-50">{mut.isPending ? "Saving…" : "Save"}</button>
        </div>
      </div>
    </Modal>
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="text-[10px] uppercase tracking-wide text-sc-dim block mb-1">{label}</label>
      {children}
    </div>
  )
}
