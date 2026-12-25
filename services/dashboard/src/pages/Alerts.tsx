/**
 * Alerts page - KAIROS feed.
 *
 * Filter chips: severity (All / Critical / Warn / Info) + ack state
 * (All / Unacknowledged / Acknowledged). Filters apply server-side
 * via query params on the hook.
 *
 * Severity color treatment uses existing sc-* tokens - no new tokens.
 *   critical → sc-error
 *   warn     → sc-glyph-gold (amber, matches the Checkpoint accent)
 *   info     → sc-muted
 *
 * Acknowledge button calls the mutation; row dims on success via the
 * acknowledged_at not-null styling.
 */
import { useState } from "react"
import { Bell, AlertTriangle, AlertCircle, Info, Check, Loader2 } from "../components/lucide"
import { useAlerts, useAcknowledgeAlert, type AlertRow, type AlertSeverity } from "../hooks/useAlerts"

const SEVERITY_ORDER: Array<{ value: AlertSeverity | "all"; label: string }> = [
  { value: "all",      label: "All" },
  { value: "critical", label: "Critical" },
  { value: "warn",     label: "Warn" },
  { value: "info",     label: "Info" },
]

const ACK_OPTIONS: Array<{ value: "all" | "false" | "true"; label: string }> = [
  { value: "all",   label: "All" },
  { value: "false", label: "Unacknowledged" },
  { value: "true",  label: "Acknowledged" },
]

function severityIcon(s: AlertSeverity) {
  if (s === "critical") return <AlertCircle size={14} className="text-sc-error" />
  if (s === "warn")     return <AlertTriangle size={14} className="text-[#E6B800]" />
  return <Info size={14} className="text-sc-muted" />
}

function severityBorder(s: AlertSeverity): string {
  if (s === "critical") return "border-l-sc-error"
  if (s === "warn")     return "border-l-[#E6B800]"
  return "border-l-sc-muted"
}

function relativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime()
  if (ms < 60_000)     return `${Math.floor(ms / 1000)}s ago`
  if (ms < 3_600_000)  return `${Math.floor(ms / 60_000)}m ago`
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ago`
  return `${Math.floor(ms / 86_400_000)}d ago`
}

function FilterChip<T extends string>({
  options, value, onChange,
}: {
  options: Array<{ value: T; label: string }>
  value: T
  onChange: (v: T) => void
}) {
  return (
    <div className="inline-flex rounded-lg bg-sc-surface border border-sc-border-strong p-0.5">
      {options.map((opt) => (
        <button
          key={opt.value}
          onClick={() => onChange(opt.value)}
          className={`px-3 py-1 text-xs rounded transition-colors ${
            value === opt.value ? "bg-sc-elevated text-sc-text" : "text-sc-muted hover:text-sc-text"
          }`}
        >
          {opt.label}
        </button>
      ))}
    </div>
  )
}

function AlertItem({ alert, onAcknowledge, ackBusy }: {
  alert: AlertRow
  onAcknowledge: (id: string) => void
  ackBusy: boolean
}) {
  const acked = alert.acknowledged_at !== null
  return (
    <div className={`rounded-lg border border-sc-border-strong border-l-2 ${severityBorder(alert.severity)} bg-sc-elevated px-4 py-3 flex items-start gap-3 ${acked ? "opacity-60" : ""}`}>
      <div className="pt-0.5">{severityIcon(alert.severity)}</div>
      <div className="flex-1 min-w-0">
        <div className="text-sm font-medium text-sc-text truncate">{alert.title}</div>
        {alert.body && (
          <div className="text-xs text-sc-muted mt-1 whitespace-pre-wrap break-words max-h-32 overflow-y-auto rounded">{formatAlertBody(alert.body)}</div>
        )}
        <div className="flex items-center gap-3 mt-2 text-[10px] text-sc-dim">
          <span>Detector: <code className="text-sc-muted">{alert.detector_id}</code></span>
          <span>First: {relativeTime(alert.first_seen_at)}</span>
          <span>Last: {relativeTime(alert.last_seen_at)}</span>
          {alert.occurrence_count > 1 && (
            <span className="text-sc-text">{alert.occurrence_count} occurrences</span>
          )}
          {acked && (
            <span className="text-sc-completion">✓ acked by {alert.acknowledged_by}</span>
          )}
        </div>
      </div>
      {!acked && (
        <button
          onClick={() => onAcknowledge(alert.id)}
          disabled={ackBusy}
          className="shrink-0 inline-flex items-center gap-1 px-3 py-1 rounded text-xs bg-sc-surface border border-sc-border-strong text-sc-muted hover:text-sc-text hover:bg-sc-elevated disabled:opacity-50 disabled:cursor-not-allowed"
          title="Acknowledge"
        >
          {ackBusy ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
          Acknowledge
        </button>
      )}
    </div>
  )
}

// Alert bodies often carry raw provider JSON (e.g. a litellm error object).
// Pretty-print it when it parses so it reads instead of dumping one long line.
function formatAlertBody(body: string): string {
  const t = body.trim()
  if ((t.startsWith("{") || t.startsWith("[")) && t.length > 40) {
    try { return JSON.stringify(JSON.parse(t), null, 2) } catch { /* not JSON, fall through */ }
  }
  return body
}

export default function Alerts() {
  const [severity, setSeverity] = useState<AlertSeverity | "all">("all")
  const [acknowledged, setAcknowledged] = useState<"all" | "true" | "false">("false")
  const { data, isLoading } = useAlerts({ severity, acknowledged })
  const ack = useAcknowledgeAlert()
  const ackBusyId = ack.isPending ? (ack.variables ?? null) : null

  const alerts = data?.alerts ?? []
  const unacked = alerts.filter((a) => a.acknowledged_at === null)

  return (
    <div className="max-w-5xl mx-auto p-6 space-y-4">
      <div className="flex items-center gap-2">
        <Bell size={18} className="text-sc-text" />
        <h1 className="text-xl font-semibold text-sc-text">Alerts</h1>
        <span className="text-xs text-sc-dim ml-auto">
          {alerts.length} {alerts.length === 1 ? "alert" : "alerts"}
        </span>
        {unacked.length > 1 && (
          <button
            onClick={() => unacked.forEach((a) => ack.mutate(a.id))}
            disabled={ack.isPending}
            className="inline-flex items-center gap-1 px-3 py-1 rounded text-xs bg-sc-surface border border-sc-border-strong text-sc-muted hover:text-sc-text hover:bg-sc-elevated disabled:opacity-50"
            title="Acknowledge all shown"
          >
            <Check size={12} /> Acknowledge all ({unacked.length})
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <FilterChip options={SEVERITY_ORDER} value={severity} onChange={setSeverity} />
        <FilterChip options={ACK_OPTIONS} value={acknowledged} onChange={setAcknowledged} />
      </div>

      {isLoading && (
        <div className="text-sm text-sc-muted">Loading…</div>
      )}
      {!isLoading && alerts.length === 0 && (
        <div className="rounded-lg border border-sc-border-strong bg-sc-surface p-8 text-center text-sm text-sc-muted">
          No alerts match the current filters.
        </div>
      )}
      {alerts.length > 0 && (
        <div className="space-y-2">
          {alerts.map((a) => (
            <AlertItem
              key={a.id}
              alert={a}
              onAcknowledge={(id) => ack.mutate(id)}
              ackBusy={ackBusyId === a.id}
            />
          ))}
        </div>
      )}
    </div>
  )
}
