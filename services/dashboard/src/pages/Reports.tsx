import { useState, useMemo } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { FileText, RefreshCw, Zap, AlertTriangle, ChevronDown, ChevronUp, Copy, Check, X, ShieldAlert, Clock } from "../components/lucide"
import LoadingOrEmpty from "../components/LoadingOrEmpty"
import ConfirmDialog from "../components/ConfirmDialog"

interface RecommendationSummary {
  counts: { pending: number; applied: number; rejected: number; dismissed: number }
  pending_by_severity: { info: number; warn: number; critical: number }
  pending_by_risk: { low: number; medium: number; high: number }
  pending_by_category: Record<string, number>
  total_pending: number
}

interface BulkApplyResult {
  applied: Array<{ id: string; title: string }>
  failed: Array<{ id: string; title: string; error: string }>
  skipped: Array<{ id: string; title: string; reason: string }>
  summary: { applied_count: number; failed_count: number; skipped_count: number }
}

interface MetaHarnessStatus {
  running: boolean
  started_at: string | null
  last_run_at: string | null
  last_run_type: string | null
  last_run_id: string | null
  next_scheduled_at: string | null
  next_scan_at: string | null
}

interface MetaHarnessConfig {
  schedule_enabled: boolean
  interval_hours: number
  auto_apply_low_risk: boolean
  last_scan_at: string | null
  updated_at: string
  next_scan_at: string | null
}

interface ImprovementResult {
  report_id: string
  recommendations_added: number
  duration_ms: number
  started_at: string
  finished_at: string
}

function friendlyError(message: string): { title: string; body: string } {
  const lower = message.toLowerCase()
  if (lower.includes("temperature") && (lower.includes("deprecated") || lower.includes("not supported"))) {
    return {
      title: "Report generation failed",
      body: "The selected model rejected one of the request settings. The compatibility sanitizer should now strip it - please retry.",
    }
  }
  if (lower.includes("invalid model") || lower.includes("model not found")) {
    return {
      title: "Report generation failed",
      body: "The model used for reports is not available. Open Models to enable a working one.",
    }
  }
  if (lower.includes("rate limit") || lower.includes("429")) {
    return {
      title: "Provider rate limited",
      body: "The model provider is throttling requests. Try again in a minute.",
    }
  }
  if (lower.includes("timeout") || lower.includes("timed out")) {
    return {
      title: "Request timed out",
      body: "The model took too long to respond. Try again, or pick a faster model.",
    }
  }
  return {
    title: "Report generation failed",
    body: "Something went wrong running the model. See technical details below.",
  }
}

function ErrorPanel({
  error,
  onRetry,
  retryDisabled,
}: {
  error: Error
  onRetry: () => void
  retryDisabled: boolean
}) {
  const [showDetails, setShowDetails] = useState(false)
  const [copied, setCopied] = useState(false)
  const friendly = friendlyError(error.message)
  const copyError = async () => {
    try {
      await navigator.clipboard.writeText(error.message)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard API can fail in non-secure contexts; ignore.
    }
  }
  return (
    <div className="rounded-lg bg-red-500/10 border border-red-500/30 p-3 text-sm">
      <div className="flex items-start gap-2">
        <AlertTriangle size={16} className="text-red-400 mt-0.5 shrink-0" />
        <div className="flex-1 min-w-0">
          <div className="font-medium text-red-300">{friendly.title}</div>
          <div className="text-red-400/90 mt-0.5">{friendly.body}</div>
          <div className="flex items-center gap-2 mt-2 flex-wrap">
            <button
              onClick={onRetry}
              disabled={retryDisabled}
              className="text-xs px-2 py-1 rounded bg-red-500/20 hover:bg-red-500/30 text-red-200 disabled:opacity-50"
            >
              Retry
            </button>
            <button
              onClick={copyError}
              className="text-xs px-2 py-1 rounded bg-sc-border-strong hover:bg-sc-meta text-sc-text-bright inline-flex items-center gap-1"
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied ? "Copied" : "Copy error"}
            </button>
            <a
              href="/models"
              className="text-xs px-2 py-1 rounded bg-sc-border-strong hover:bg-sc-meta text-sc-text-bright"
            >
              Open Models
            </a>
            <button
              onClick={() => setShowDetails((s) => !s)}
              className="text-xs text-red-300 hover:text-red-200 inline-flex items-center gap-1 ml-auto"
            >
              {showDetails ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              {showDetails ? "Hide technical details" : "Show technical details"}
            </button>
          </div>
          {showDetails && (
            <pre className="mt-2 p-2 text-[11px] text-red-300/80 bg-sc-bg rounded border border-red-500/20 whitespace-pre-wrap break-all max-h-48 overflow-auto">
              {error.message}
            </pre>
          )}
        </div>
      </div>
    </div>
  )
}

interface Recommendation {
  id: string
  report_id: string
  title: string
  rationale: string
  category: string
  severity: "info" | "warn" | "critical"
  risk_level: "low" | "medium" | "high"
  status: "pending" | "applied" | "rejected" | "dismissed"
  applied_notes: string | null
  applied_at: string | null
  rejected_at: string | null
  created_at: string
  // Executable action (migration 119); null/absent = advisory-only
  action?: { type: string; params: Record<string, unknown> } | null
  executed_at?: string | null
  execution_result?: { ok: boolean; detail?: Record<string, unknown>; error?: string } | null
  // Joined from reports when listed via /v1/meta-harness/recommendations
  period_start?: string
  period_end?: string
}

interface Report {
  id: string
  report_type: string
  period_start: string
  period_end: string
  summary: string
  data?: Record<string, unknown>
  created_at: string
  recommendations?: Recommendation[]
}

const REPORT_TYPE_LABELS: Record<string, string> = {
  weekly: "Weekly Report",
  manual_improvement: "Manual Improvement Run",
  scheduled_improvement: "Improvement Scan",
}

export default function Reports() {
  const qc = useQueryClient()
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [view, setView] = useState<"reports" | "recommendations">("reports")
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [confirmModal, setConfirmModal] = useState<null | { mode: "all" | "selected"; ids: string[] }>(null)
  const [confirmImprove, setConfirmImprove] = useState(false)
  const [includeHighRisk, setIncludeHighRisk] = useState(false)
  const [bulkResult, setBulkResult] = useState<BulkApplyResult | null>(null)

  const { data, isLoading } = useQuery({
    queryKey: ["reports"],
    queryFn: () => apiFetch<{ reports: Report[]; total: number }>("/v1/reports"),
  })

  const { data: status, refetch: refetchStatus } = useQuery({
    queryKey: ["meta-harness-status"],
    queryFn: () => apiFetch<MetaHarnessStatus>("/v1/meta-harness/status"),
    // Poll while a run is in flight so the "Improving…" badge updates.
    refetchInterval: (q) => (q.state.data?.running ? 2000 : false),
  })

  const { data: openRecs } = useQuery({
    queryKey: ["recommendations", "pending"],
    queryFn: () => apiFetch<{ recommendations: Recommendation[] }>("/v1/meta-harness/recommendations?status=pending"),
    enabled: view === "recommendations",
  })

  const { data: summary } = useQuery({
    queryKey: ["recommendations", "summary"],
    queryFn: () => apiFetch<RecommendationSummary>("/v1/meta-harness/summary"),
    enabled: view === "recommendations",
  })

  const bulkApplyMutation = useMutation({
    mutationFn: (payload: { recommendation_ids?: string[]; include_risk_levels: string[] }) =>
      apiFetch<BulkApplyResult>("/v1/meta-harness/recommendations/bulk-apply", {
        method: "POST",
        body: JSON.stringify(payload),
      }),
    onSuccess: (result) => {
      setBulkResult(result)
      setConfirmModal(null)
      setSelectedIds(new Set())
      qc.invalidateQueries({ queryKey: ["recommendations"] })
    },
  })

  const generateMutation = useMutation({
    mutationFn: () => apiFetch<Report>("/v1/reports/generate", { method: "POST" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["reports"] })
      qc.invalidateQueries({ queryKey: ["recommendations"] })
      qc.invalidateQueries({ queryKey: ["meta-harness-status"] })
    },
  })

  const improveMutation = useMutation({
    mutationFn: () => apiFetch<ImprovementResult>("/v1/meta-harness/run-now", { method: "POST" }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["reports"] })
      qc.invalidateQueries({ queryKey: ["recommendations"] })
      refetchStatus()
    },
  })

  const { data: expandedReport } = useQuery({
    queryKey: ["report", expandedId],
    queryFn: () => apiFetch<Report>(`/v1/reports/${expandedId}`),
    enabled: !!expandedId,
  })

  const fmtDate = (d: string) => new Date(d).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })

  const onRecChanged = () => {
    qc.invalidateQueries({ queryKey: ["recommendations"] })
    if (expandedId) qc.invalidateQueries({ queryKey: ["report", expandedId] })
  }

  return (
    <div className="space-y-6 max-w-4xl">
      <div className="flex items-center justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl font-bold text-white">Meta-Harness</h1>
          <div className="text-xs text-sc-dim mt-1 space-y-0.5">
            {status?.next_scan_at && (
              <div>
                Next scan: <span className="text-sc-text-secondary">{new Date(status.next_scan_at).toLocaleString()}</span>
              </div>
            )}
            {status?.next_scheduled_at && (
              <div>
                Next weekly report: <span className="text-sc-text-secondary">{new Date(status.next_scheduled_at).toLocaleString()}</span>
              </div>
            )}
            {status?.last_run_at && (
              <div>
                Last run: <span className="text-sc-text-secondary">{new Date(status.last_run_at).toLocaleString()}</span>
                {status.last_run_type === "manual_improvement" && (
                  <span className="ml-1 text-[10px] px-1 py-0.5 rounded bg-sc-elevated text-sc-muted">manual</span>
                )}
                {status.last_run_type === "scheduled_improvement" && (
                  <span className="ml-1 text-[10px] px-1 py-0.5 rounded bg-sc-elevated text-sc-muted">scan</span>
                )}
              </div>
            )}
            {status?.running && (
              <div className="text-yellow-400 inline-flex items-center gap-1">
                <RefreshCw size={10} className="animate-spin" />
                Improvement run in progress
                {status.started_at && (
                  <span className="text-sc-dim">
                    (started {new Date(status.started_at).toLocaleTimeString()})
                  </span>
                )}
              </div>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button
            onClick={() => setConfirmImprove(true)}
            disabled={improveMutation.isPending || status?.running}
            className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm bg-emerald-600 text-white hover:bg-emerald-500 disabled:opacity-50 transition-colors"
            title="Run the self-improvement loop now instead of waiting for the weekly schedule"
          >
            <Zap size={14} className={improveMutation.isPending || status?.running ? "animate-pulse" : ""} />
            {improveMutation.isPending || status?.running ? "Improving…" : "Improve Performance Now"}
          </button>
          <button
            onClick={() => generateMutation.mutate()}
            disabled={generateMutation.isPending}
            className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50 transition-colors"
          >
            <RefreshCw size={14} className={generateMutation.isPending ? "animate-spin" : ""} />
            {generateMutation.isPending ? "Generating..." : "Generate Report Now"}
          </button>
        </div>
      </div>

      <ScheduleCard />
      <AutonomyPanel />

      {improveMutation.isSuccess && improveMutation.data && (
        <div className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-sm text-emerald-300">
          Improvement run completed - {improveMutation.data.recommendations_added} new recommendation
          {improveMutation.data.recommendations_added === 1 ? "" : "s"}
          {" "}({(improveMutation.data.duration_ms / 1000).toFixed(1)}s).
        </div>
      )}

      {improveMutation.isError && (
        <ErrorPanel
          error={improveMutation.error as Error}
          onRetry={() => improveMutation.mutate()}
          retryDisabled={improveMutation.isPending || !!status?.running}
        />
      )}

      <div className="flex gap-2 border-b border-sc-border">
        <button
          onClick={() => setView("reports")}
          className={`px-3 py-2 text-sm transition-colors ${
            view === "reports"
              ? "text-white border-b-2 border-sc-accent -mb-px"
              : "text-sc-dim hover:text-sc-text-secondary"
          }`}
        >
          Reports
        </button>
        <button
          onClick={() => setView("recommendations")}
          className={`px-3 py-2 text-sm transition-colors ${
            view === "recommendations"
              ? "text-white border-b-2 border-sc-accent -mb-px"
              : "text-sc-dim hover:text-sc-text-secondary"
          }`}
        >
          Open Recommendations
        </button>
      </div>

      {generateMutation.isError && (
        <ErrorPanel
          error={generateMutation.error as Error}
          onRetry={() => generateMutation.mutate()}
          retryDisabled={generateMutation.isPending}
        />
      )}

      {view === "reports" ? (
        <LoadingOrEmpty isLoading={isLoading} isEmpty={(data?.reports ?? []).length === 0} emptyMessage="No reports yet. Click 'Generate Report Now' to create one.">
          <div className="space-y-3">
            {(data?.reports ?? []).map((r) => (
              <div key={r.id} className="rounded-lg border border-sc-border bg-sc-surface overflow-hidden">
                <button
                  onClick={() => setExpandedId(expandedId === r.id ? null : r.id)}
                  className="w-full p-4 text-left hover:bg-sc-elevated/50 transition-colors"
                >
                  <div className="flex items-center justify-between mb-1">
                    <span className="text-sm font-medium text-white">
                      {REPORT_TYPE_LABELS[r.report_type] ?? r.report_type}
                    </span>
                    <span className="text-xs text-sc-dim">{fmtDate(r.created_at)}</span>
                  </div>
                  <div className="text-xs text-sc-dim mb-2">
                    {fmtDate(r.period_start)} &mdash; {fmtDate(r.period_end)}
                  </div>
                  <div className="text-sm text-sc-muted line-clamp-2">{r.summary.slice(0, 200)}</div>
                </button>

                {expandedId === r.id && expandedReport ? (
                  <div className="p-4 border-t border-sc-border bg-sc-bg/50">
                    <h3 className="text-sm font-medium text-sc-text-secondary mb-3">Full Summary</h3>
                    <div className="text-sm text-sc-muted whitespace-pre-wrap mb-4">{expandedReport.summary}</div>

                    {expandedReport.data ? (
                      <>
                        <h3 className="text-sm font-medium text-sc-text-secondary mb-2">Metrics Data</h3>
                        <MetricsPreview data={expandedReport.data} />
                      </>
                    ) : null}

                    {expandedReport.recommendations && expandedReport.recommendations.length > 0 ? (
                      <div className="mt-6">
                        <h3 className="text-sm font-medium text-sc-text-secondary mb-3">Recommendations</h3>
                        <div className="space-y-2">
                          {expandedReport.recommendations.map((rec) => (
                            <RecommendationCard key={rec.id} rec={rec} onChanged={onRecChanged} />
                          ))}
                        </div>
                      </div>
                    ) : (
                      <div className="mt-4 text-xs text-sc-dim italic">No recommendations from this report.</div>
                    )}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </LoadingOrEmpty>
      ) : (
        <RecommendationsView
          openRecs={openRecs}
          summary={summary}
          fmtDate={fmtDate}
          onRecChanged={onRecChanged}
          selectedIds={selectedIds}
          setSelectedIds={setSelectedIds}
          bulkResult={bulkResult}
          setBulkResult={setBulkResult}
          openConfirm={(mode, ids) => setConfirmModal({ mode, ids })}
        />
      )}

      {confirmImprove && (
        <ConfirmDialog
          title="Run the self-improvement loop now?"
          message="This runs the meta-harness improvement loop immediately. If auto-apply for low-risk changes is on, it may apply some changes automatically."
          confirmLabel="Run it"
          pending={improveMutation.isPending}
          onCancel={() => setConfirmImprove(false)}
          onConfirm={() => { improveMutation.mutate(); setConfirmImprove(false) }}
        />
      )}
      {confirmModal && (
        <BulkApplyConfirmModal
          mode={confirmModal.mode}
          ids={confirmModal.ids}
          recs={openRecs?.recommendations ?? []}
          includeHighRisk={includeHighRisk}
          setIncludeHighRisk={setIncludeHighRisk}
          isPending={bulkApplyMutation.isPending}
          error={bulkApplyMutation.isError ? (bulkApplyMutation.error as Error).message : null}
          onCancel={() => {
            setConfirmModal(null)
            bulkApplyMutation.reset()
          }}
          onConfirm={() => {
            const include_risk_levels = includeHighRisk ? ["low", "medium", "high"] : ["low", "medium"]
            const payload: { recommendation_ids?: string[]; include_risk_levels: string[] } = {
              include_risk_levels,
            }
            if (confirmModal.mode === "selected") payload.recommendation_ids = confirmModal.ids
            bulkApplyMutation.mutate(payload)
          }}
        />
      )}
    </div>
  )
}

const INTERVAL_PRESETS: Array<{ hours: number; label: string }> = [
  { hours: 6, label: "Every 6 hours" },
  { hours: 12, label: "Every 12 hours" },
  { hours: 24, label: "Daily" },
  { hours: 48, label: "Every 2 days" },
  { hours: 168, label: "Weekly" },
]

function ScheduleCard() {
  const qc = useQueryClient()
  const [customHours, setCustomHours] = useState("")
  const [showCustom, setShowCustom] = useState(false)

  const { data: config } = useQuery({
    queryKey: ["meta-harness-config"],
    queryFn: () => apiFetch<MetaHarnessConfig>("/v1/meta-harness/config"),
  })

  const updateMutation = useMutation({
    mutationFn: (patch: Partial<Pick<MetaHarnessConfig, "schedule_enabled" | "interval_hours" | "auto_apply_low_risk">>) =>
      apiFetch<MetaHarnessConfig>("/v1/meta-harness/config", {
        method: "PUT",
        body: JSON.stringify(patch),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["meta-harness-config"] })
      qc.invalidateQueries({ queryKey: ["meta-harness-status"] })
      setShowCustom(false)
      setCustomHours("")
    },
  })

  if (!config) return null

  const isPreset = INTERVAL_PRESETS.some((p) => p.hours === config.interval_hours)
  const selectValue = showCustom || !isPreset ? "custom" : String(config.interval_hours)
  const customValid = /^\d+$/.test(customHours) && Number(customHours) >= 1 && Number(customHours) <= 720

  return (
    <div className="rounded-lg border border-sc-border bg-sc-surface p-4 space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Clock size={15} className="text-sc-muted" />
          <span className="text-sm font-medium text-white">Background Self-Improvement Scan</span>
        </div>
        <button
          role="switch"
          aria-checked={config.schedule_enabled}
          onClick={() => updateMutation.mutate({ schedule_enabled: !config.schedule_enabled })}
          disabled={updateMutation.isPending}
          className={`relative w-9 h-5 rounded-full transition-colors disabled:opacity-50 ${
            config.schedule_enabled ? "bg-emerald-600" : "bg-sc-border-strong"
          }`}
          title={config.schedule_enabled ? "Scan enabled - click to pause" : "Scan paused - click to enable"}
        >
          <span
            className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white transition-transform ${
              config.schedule_enabled ? "translate-x-4" : ""
            }`}
          />
        </button>
      </div>

      <div className="text-xs text-sc-dim">
        Scans system metrics and files new improvement recommendations on a schedule. Runs even when nobody is looking.
      </div>

      <div className="flex items-center gap-3 flex-wrap">
        <label className="text-xs text-sc-muted" htmlFor="scan-interval">Frequency</label>
        <select
          id="scan-interval"
          value={selectValue}
          disabled={!config.schedule_enabled || updateMutation.isPending}
          onChange={(e) => {
            if (e.target.value === "custom") {
              setShowCustom(true)
              setCustomHours(String(config.interval_hours))
            } else {
              setShowCustom(false)
              updateMutation.mutate({ interval_hours: Number(e.target.value) })
            }
          }}
          className="text-xs px-2 py-1.5 rounded bg-sc-bg border border-sc-border text-sc-text-bright disabled:opacity-50"
        >
          {INTERVAL_PRESETS.map((p) => (
            <option key={p.hours} value={String(p.hours)}>{p.label}</option>
          ))}
          <option value="custom">
            {isPreset ? "Custom…" : `Custom (every ${config.interval_hours}h)`}
          </option>
        </select>

        {(showCustom || !isPreset) && (
          <div className="flex items-center gap-1.5">
            <input
              type="number"
              min={1}
              max={720}
              value={customHours}
              onChange={(e) => setCustomHours(e.target.value)}
              placeholder={String(config.interval_hours)}
              disabled={!config.schedule_enabled || updateMutation.isPending}
              className="w-20 text-xs px-2 py-1.5 rounded bg-sc-bg border border-sc-border text-sc-text-bright disabled:opacity-50"
            />
            <span className="text-xs text-sc-dim">hours</span>
            <button
              onClick={() => updateMutation.mutate({ interval_hours: Number(customHours) })}
              disabled={!customValid || !config.schedule_enabled || updateMutation.isPending}
              className="text-xs px-2 py-1.5 rounded bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50"
            >
              Set
            </button>
          </div>
        )}
      </div>

      <label className="flex items-start gap-2 cursor-pointer">
        <input
          type="checkbox"
          checked={config.auto_apply_low_risk}
          disabled={updateMutation.isPending}
          onChange={(e) => updateMutation.mutate({ auto_apply_low_risk: e.target.checked })}
          className="mt-0.5"
        />
        <span className="text-xs text-sc-muted">
          Auto-execute low-risk improvements
          <span className="block text-sc-dim">
            New low-risk recommendations that carry a safe, whitelisted action run automatically during the scan.
            Everything else - including all medium and high risk - waits for your review.
          </span>
        </span>
      </label>

      <div className="text-xs text-sc-dim flex gap-4 flex-wrap">
        {config.next_scan_at && config.schedule_enabled && (
          <span>
            Next scan: <span className="text-sc-text-secondary">{new Date(config.next_scan_at).toLocaleString()}</span>
          </span>
        )}
        {!config.schedule_enabled && <span className="text-yellow-400">Scan paused</span>}
        {config.last_scan_at && (
          <span>
            Last scan: <span className="text-sc-text-secondary">{new Date(config.last_scan_at).toLocaleString()}</span>
          </span>
        )}
      </div>

      {updateMutation.isError && (
        <div className="text-xs text-red-400">
          Failed to update schedule: {(updateMutation.error as Error).message}
        </div>
      )}
    </div>
  )
}

interface RegistryAction {
  type: string
  description: string
  params: Record<string, string>
  risk_floor: "low" | "medium" | "high"
}

interface ExecutionRow {
  id: string
  title: string
  category: string
  risk_level: string
  status: string
  action: { type: string; params: Record<string, unknown> }
  executed_at: string | null
  execution_result: { ok: boolean; detail?: Record<string, unknown>; error?: string }
  applied_notes: string | null
  updated_at: string
}

const WATCH_LIST = [
  "How many tasks ran and how many succeeded",
  "What each AI model is costing, how fast it responds, and how often it errors",
  "Errors that keep repeating in the logs",
  "Alarms raised by KAIROS, the always-on system monitor",
  "The routing rules that decide which model handles which request",
  "The health of every model in the registry",
  "Your past decisions - anything you rejected stays rejected",
]

function AutonomyPanel() {
  const [open, setOpen] = useState(false)

  const { data: registry } = useQuery({
    queryKey: ["meta-harness-actions"],
    queryFn: () => apiFetch<{ actions: RegistryAction[] }>("/v1/meta-harness/actions"),
    enabled: open,
  })
  const { data: executions } = useQuery({
    queryKey: ["meta-harness-executions"],
    queryFn: () => apiFetch<{ executions: ExecutionRow[] }>("/v1/meta-harness/executions?limit=8"),
    enabled: open,
  })

  const fmtTs = (s: string | null) =>
    s ? new Date(s).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : ""
  const autoActions = (registry?.actions ?? []).filter((a) => a.risk_floor === "low")
  const approvalActions = (registry?.actions ?? []).filter((a) => a.risk_floor !== "low")

  return (
    <div className="rounded-lg border border-sc-border bg-sc-surface p-4">
      <button
        onClick={() => setOpen(!open)}
        className="w-full flex items-center justify-between gap-2 text-left"
      >
        <span className="flex items-center gap-2">
          <ShieldAlert size={15} className="text-sc-muted" />
          <span className="text-sm font-medium text-white">How the self-improvement system works</span>
        </span>
        {open ? <ChevronUp size={14} className="text-sc-dim" /> : <ChevronDown size={14} className="text-sc-dim" />}
      </button>

      {open && (
        <div className="mt-4 space-y-5 text-xs">
          <div>
            <h4 className="text-sc-text-secondary font-medium mb-2">What it watches</h4>
            <ul className="space-y-1 text-sc-muted list-disc pl-4">
              {WATCH_LIST.map((item) => <li key={item}>{item}</li>)}
            </ul>
            <p className="text-sc-dim mt-2">
              On every scan it studies all of this, writes up concrete suggestions, and never repeats
              advice you already acted on or turned down.
            </p>
          </div>

          <div>
            <h4 className="text-sc-text-secondary font-medium mb-2">What it can change on its own</h4>
            {autoActions.length > 0 ? (
              <ul className="space-y-1 text-sc-muted list-disc pl-4">
                {autoActions.map((a) => <li key={a.type}>{a.description}</li>)}
              </ul>
            ) : (
              <p className="text-sc-dim">Nothing - loading…</p>
            )}
            <p className="text-sc-dim mt-2">
              These are the safest tweaks, and they only run automatically when “Auto-execute low-risk
              improvements” is switched on above. Everything it does is recorded below.
            </p>
          </div>

          <div>
            <h4 className="text-sc-text-secondary font-medium mb-2">What needs your approval first</h4>
            {approvalActions.length > 0 ? (
              <ul className="space-y-1 text-sc-muted list-disc pl-4">
                {approvalActions.map((a) => <li key={a.type}>{a.description}</li>)}
              </ul>
            ) : (
              <p className="text-sc-dim">Loading…</p>
            )}
            <p className="text-sc-dim mt-2">
              These change how the system behaves, so they always wait for you. When you press
              “Apply &amp; Execute” on a suggestion, the change happens for real and the result is
              recorded. If it can’t be done, the suggestion stays open and tells you why.
            </p>
          </div>

          <div>
            <h4 className="text-sc-text-secondary font-medium mb-2">Recent changes it made</h4>
            {executions && executions.executions.length > 0 ? (
              <ul className="space-y-1.5">
                {executions.executions.map((e) => (
                  <li key={e.id} className="flex items-start gap-2 text-sc-muted">
                    <span className={`mt-0.5 shrink-0 w-1.5 h-1.5 rounded-full ${e.execution_result.ok ? "bg-emerald-400" : "bg-red-400"}`} />
                    <span>
                      {e.title}
                      <span className="text-sc-dim"> - {e.execution_result.ok ? "done" : `failed: ${e.execution_result.error ?? "unknown"}`} · {fmtTs(e.executed_at ?? e.updated_at)}</span>
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sc-dim">No autonomous changes yet. When the system changes something, it shows up here.</p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

function RecommendationsView({
  openRecs,
  summary,
  fmtDate,
  onRecChanged,
  selectedIds,
  setSelectedIds,
  bulkResult,
  setBulkResult,
  openConfirm,
}: {
  openRecs: { recommendations: Recommendation[] } | undefined
  summary: RecommendationSummary | undefined
  fmtDate: (d: string) => string
  onRecChanged: () => void
  selectedIds: Set<string>
  setSelectedIds: (s: Set<string>) => void
  bulkResult: BulkApplyResult | null
  setBulkResult: (r: BulkApplyResult | null) => void
  openConfirm: (mode: "all" | "selected", ids: string[]) => void
}) {
  const recs = openRecs?.recommendations ?? []
  const pendingIds = useMemo(() => recs.filter((r) => r.status === "pending").map((r) => r.id), [recs])

  const toggleSelect = (id: string) => {
    const next = new Set(selectedIds)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setSelectedIds(next)
  }
  const selectAll = () => setSelectedIds(new Set(pendingIds))
  const clearSelection = () => setSelectedIds(new Set())

  const selectedCount = selectedIds.size
  const allSelected = selectedCount > 0 && selectedCount === pendingIds.length

  return (
    <div className="space-y-3">
      {summary && summary.total_pending > 0 && (
        <PendingSummary summary={summary} />
      )}

      {bulkResult && (
        <BulkResultBanner result={bulkResult} onDismiss={() => setBulkResult(null)} />
      )}

      {!openRecs ? (
        <p className="text-sc-dim">Loading recommendations...</p>
      ) : recs.length === 0 ? (
        <div className="p-8 text-center text-sc-dim border border-sc-border rounded-lg bg-sc-surface">
          <FileText size={32} className="mx-auto mb-2 opacity-50" />
          <p className="text-sm">No pending recommendations.</p>
          <p className="text-xs mt-1">Generate a report or run Meta-Harness to find new improvements.</p>
        </div>
      ) : (
        <>
          <div className="flex items-center gap-2 flex-wrap p-2 rounded-lg bg-sc-surface border border-sc-border">
            <label className="flex items-center gap-1.5 text-xs text-sc-text-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={allSelected}
                onChange={(e) => (e.target.checked ? selectAll() : clearSelection())}
                className="rounded"
              />
              Select all pending
            </label>
            {selectedCount > 0 && (
              <span className="text-xs text-sc-muted">{selectedCount} selected</span>
            )}
            <div className="flex-1" />
            {selectedCount > 0 && (
              <button
                onClick={() => openConfirm("selected", Array.from(selectedIds))}
                className="text-xs px-2.5 py-1 rounded bg-green-600 text-white hover:bg-green-500"
              >
                Apply Selected ({selectedCount})
              </button>
            )}
            <button
              onClick={() => openConfirm("all", pendingIds)}
              disabled={pendingIds.length === 0}
              className="text-xs px-2.5 py-1 rounded bg-emerald-600 text-white hover:bg-emerald-500 disabled:opacity-50 inline-flex items-center gap-1"
            >
              <Check size={12} />
              Apply All Pending ({pendingIds.length})
            </button>
          </div>

          {recs.map((rec) => (
            <div key={rec.id} className="space-y-1">
              {rec.period_start && rec.period_end && (
                <div className="text-[10px] text-sc-dim px-1">
                  From report: {fmtDate(rec.period_start)} &mdash; {fmtDate(rec.period_end)}
                </div>
              )}
              <RecommendationCard
                rec={rec}
                onChanged={onRecChanged}
                selected={selectedIds.has(rec.id)}
                onToggleSelect={rec.status === "pending" ? () => toggleSelect(rec.id) : undefined}
              />
            </div>
          ))}
        </>
      )}
    </div>
  )
}

function PendingSummary({ summary }: { summary: RecommendationSummary }) {
  const cats = Object.entries(summary.pending_by_category).sort((a, b) => b[1] - a[1])
  return (
    <div className="rounded-lg border border-sc-border bg-sc-surface p-3">
      <div className="text-sm text-sc-text-bright mb-2">
        <span className="font-semibold">{summary.total_pending}</span>
        {" "}pending recommendation{summary.total_pending === 1 ? "" : "s"} from the latest Meta-Harness reports.
      </div>
      <div className="flex items-center gap-2 flex-wrap text-[11px]">
        {summary.pending_by_severity.critical > 0 && (
          <Pill color="red" label={`Critical: ${summary.pending_by_severity.critical}`} />
        )}
        {summary.pending_by_severity.warn > 0 && (
          <Pill color="yellow" label={`Warn: ${summary.pending_by_severity.warn}`} />
        )}
        {summary.pending_by_risk.high > 0 && (
          <Pill color="orange" label={`High risk: ${summary.pending_by_risk.high}`} />
        )}
        {summary.counts.applied > 0 && (
          <Pill color="green" label={`Applied: ${summary.counts.applied}`} />
        )}
        {summary.counts.rejected > 0 && (
          <Pill color="zinc" label={`Rejected: ${summary.counts.rejected}`} />
        )}
        {cats.slice(0, 5).map(([cat, n]) => (
          <Pill key={cat} color="blue" label={`${cat}: ${n}`} />
        ))}
      </div>
    </div>
  )
}

function Pill({ color, label }: { color: "red" | "yellow" | "orange" | "green" | "blue" | "zinc"; label: string }) {
  const palette: Record<string, string> = {
    red: "bg-red-500/10 text-red-300 border-red-500/30",
    yellow: "bg-yellow-500/10 text-yellow-300 border-yellow-500/30",
    orange: "bg-orange-500/10 text-orange-300 border-orange-500/30",
    green: "bg-green-500/10 text-green-300 border-green-500/30",
    blue: "bg-sc-accent/10 text-sc-accent border-sc-accent/30",
    zinc: "bg-sc-border-strong/40 text-sc-text-secondary border-sc-border-strong",
  }
  return <span className={`px-1.5 py-0.5 rounded border ${palette[color]}`}>{label}</span>
}

function BulkResultBanner({ result, onDismiss }: { result: BulkApplyResult; onDismiss: () => void }) {
  const { applied_count, failed_count, skipped_count } = result.summary
  const tone = failed_count > 0 ? "yellow" : "green"
  const palette = tone === "green"
    ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-200"
    : "bg-yellow-500/10 border-yellow-500/30 text-yellow-200"
  return (
    <div className={`rounded-lg border p-3 text-sm ${palette}`}>
      <div className="flex items-start gap-2">
        <div className="flex-1">
          <div>
            Applied {applied_count} recommendation{applied_count === 1 ? "" : "s"}
            {failed_count > 0 && `. ${failed_count} failed`}
            {skipped_count > 0 && `. ${skipped_count} skipped`}.
          </div>
          {failed_count > 0 && (
            <ul className="mt-1 text-xs space-y-0.5">
              {result.failed.map((f) => (
                <li key={f.id} className="text-red-300">• {f.title}: {f.error}</li>
              ))}
            </ul>
          )}
          {skipped_count > 0 && (
            <ul className="mt-1 text-xs space-y-0.5 opacity-80">
              {result.skipped.map((s) => (
                <li key={s.id}>• {s.title} - {s.reason}</li>
              ))}
            </ul>
          )}
        </div>
        <button onClick={onDismiss} className="text-sc-muted hover:text-white">
          <X size={14} />
        </button>
      </div>
    </div>
  )
}

function BulkApplyConfirmModal({
  mode,
  ids,
  recs,
  includeHighRisk,
  setIncludeHighRisk,
  isPending,
  error,
  onCancel,
  onConfirm,
}: {
  mode: "all" | "selected"
  ids: string[]
  recs: Recommendation[]
  includeHighRisk: boolean
  setIncludeHighRisk: (v: boolean) => void
  isPending: boolean
  error: string | null
  onCancel: () => void
  onConfirm: () => void
}) {
  // Restrict the preview to the rows actually in scope so the modal numbers
  // match what the API will see (mode=selected uses ids; mode=all uses all
  // pending shown to the user).
  const scopedRecs = useMemo(
    () => (mode === "selected" ? recs.filter((r) => ids.includes(r.id)) : recs.filter((r) => r.status === "pending")),
    [mode, ids, recs],
  )
  const highRiskCount = scopedRecs.filter((r) => r.risk_level === "high").length
  const willApplyCount = scopedRecs.filter((r) => r.risk_level !== "high" || includeHighRisk).length

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-md rounded-lg bg-sc-surface border border-sc-border-strong shadow-xl">
        <div className="p-4 border-b border-sc-border">
          <h2 className="text-base font-semibold text-white">
            {mode === "all" ? "Apply all pending recommendations?" : `Apply ${ids.length} selected recommendation${ids.length === 1 ? "" : "s"}?`}
          </h2>
        </div>
        <div className="p-4 space-y-3 text-sm text-sc-text-secondary">
          <p>
            This will apply <span className="font-semibold text-white">{willApplyCount}</span> Meta-Harness
            recommendation{willApplyCount === 1 ? "" : "s"}. You can review each item before applying, or continue
            and apply them all now.
          </p>
          <p className="text-xs text-sc-dim">
            Some recommendations may change prompts, settings, or tool behavior.
          </p>
          {highRiskCount > 0 && (
            <label className="flex items-start gap-2 p-2 rounded border border-orange-500/30 bg-orange-500/10 text-xs text-orange-200 cursor-pointer">
              <input
                type="checkbox"
                checked={includeHighRisk}
                onChange={(e) => setIncludeHighRisk(e.target.checked)}
                className="mt-0.5"
              />
              <span className="flex items-start gap-1">
                <ShieldAlert size={12} className="mt-0.5 shrink-0" />
                Include {highRiskCount} high-risk recommendation{highRiskCount === 1 ? "" : "s"}.
                These may change prompts, tool behavior, or other behavior-changing settings.
              </span>
            </label>
          )}
          {error && (
            <div className="p-2 rounded bg-red-500/10 border border-red-500/30 text-red-300 text-xs">
              {error}
            </div>
          )}
        </div>
        <div className="p-4 border-t border-sc-border flex items-center justify-end gap-2">
          <button
            onClick={onCancel}
            disabled={isPending}
            className="px-3 py-1.5 text-sm rounded bg-sc-elevated text-sc-text-bright hover:bg-sc-border-strong disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            onClick={onConfirm}
            disabled={isPending || willApplyCount === 0}
            className="px-3 py-1.5 text-sm rounded bg-emerald-600 text-white hover:bg-emerald-500 disabled:opacity-50 inline-flex items-center gap-1"
          >
            {isPending ? <RefreshCw size={12} className="animate-spin" /> : <Check size={12} />}
            {isPending ? "Applying…" : `Apply ${willApplyCount === scopedRecs.length ? "All" : willApplyCount}`}
          </button>
        </div>
      </div>
    </div>
  )
}

function MetricsPreview({ data }: { data: Record<string, unknown> }) {
  const tasks = data.tasks as Record<string, number> | undefined
  const cost = data.cost as Record<string, number> | undefined
  const models = data.models as Array<Record<string, unknown>> | undefined

  return (
    <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
      {tasks ? (
        <>
          <Stat label="Tasks" value={String(tasks.total)} />
          <Stat label="Success Rate" value={`${tasks.success_rate}%`} />
          <Stat label="Failed" value={String(tasks.failed)} />
          <Stat label="Avg Latency" value={tasks.avg_latency_ms > 0 ? `${(tasks.avg_latency_ms / 1000).toFixed(1)}s` : "N/A"} />
        </>
      ) : null}
      {cost ? (
        <>
          <Stat label="Total Cost" value={`$${cost.total_usd.toFixed(4)}`} />
          <Stat label="Avg/Task" value={`$${cost.avg_per_task.toFixed(4)}`} />
        </>
      ) : null}
      {models && models.length > 0 ? (
        <Stat label="Top Model" value={`${models[0].name} (${models[0].calls} calls)`} />
      ) : null}
    </div>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="p-2 rounded bg-sc-elevated/50">
      <div className="text-[10px] text-sc-dim">{label}</div>
      <div className="text-sm font-medium text-sc-text-bright">{value}</div>
    </div>
  )
}

function RecommendationCard({
  rec,
  onChanged,
  selected,
  onToggleSelect,
}: {
  rec: Recommendation
  onChanged: () => void
  selected?: boolean
  onToggleSelect?: () => void
}) {
  const [notes, setNotes] = useState("")
  const [showNotes, setShowNotes] = useState(false)

  const apply = useMutation({
    mutationFn: () =>
      apiFetch(`/v1/meta-harness/recommendations/${rec.id}/apply`, {
        method: "POST",
        body: JSON.stringify({ notes: notes || undefined }),
      }),
    onSuccess: () => {
      onChanged()
      setShowNotes(false)
      setNotes("")
    },
  })

  const reject = useMutation({
    mutationFn: () =>
      apiFetch(`/v1/meta-harness/recommendations/${rec.id}/reject`, {
        method: "POST",
        body: JSON.stringify({ notes: notes || undefined }),
      }),
    onSuccess: () => {
      onChanged()
      setShowNotes(false)
      setNotes("")
    },
  })

  const reset = useMutation({
    mutationFn: () =>
      apiFetch(`/v1/meta-harness/recommendations/${rec.id}/reset`, { method: "POST" }),
    onSuccess: () => onChanged(),
  })

  const severityColors: Record<string, string> = {
    critical: "bg-red-500/10 text-red-400 border-red-500/30",
    warn: "bg-yellow-500/10 text-yellow-400 border-yellow-500/30",
    info: "bg-sc-accent/10 text-sc-accent border-sc-accent/30",
  }
  const statusColors: Record<string, string> = {
    pending: "bg-sc-border-strong text-sc-text-secondary",
    applied: "bg-green-500/10 text-green-400",
    rejected: "bg-sc-dim/10 text-sc-muted",
    dismissed: "bg-sc-dim/10 text-sc-dim",
  }
  const riskColors: Record<string, string> = {
    low: "bg-green-500/10 text-green-300",
    medium: "bg-sc-border-strong text-sc-text-secondary",
    high: "bg-orange-500/10 text-orange-300",
  }
  const fmtTs = (s: string | null) =>
    s ? new Date(s).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : ""
  const failedToApply = apply.isError

  return (
    <div className={`rounded-lg border p-3 ${severityColors[rec.severity] ?? severityColors.info}`}>
      <div className="flex items-start justify-between gap-2">
        {onToggleSelect && (
          <input
            type="checkbox"
            checked={!!selected}
            onChange={onToggleSelect}
            className="mt-1 rounded shrink-0"
            aria-label={`Select ${rec.title}`}
          />
        )}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1 flex-wrap">
            <span className="text-sm font-medium text-white">{rec.title}</span>
            <span className={`text-[10px] px-1.5 py-0.5 rounded ${statusColors[rec.status]}`}>{rec.status}</span>
            <span className={`text-[10px] px-1.5 py-0.5 rounded ${riskColors[rec.risk_level] ?? riskColors.medium}`}>
              risk: {rec.risk_level}
            </span>
            <span className="text-[10px] text-sc-dim">{rec.category}</span>
            {rec.action && (
              <span
                className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-300 inline-flex items-center gap-1"
                title={JSON.stringify(rec.action.params)}
              >
                <Zap size={9} />
                {rec.action.type}
              </span>
            )}
            {failedToApply && (
              <span className="text-[10px] px-1.5 py-0.5 rounded bg-red-500/10 text-red-300">failed to apply</span>
            )}
          </div>
          <p className="text-xs text-sc-muted leading-relaxed">{rec.rationale}</p>
          {rec.executed_at && rec.execution_result?.ok && (
            <p className="text-[10px] text-emerald-300/90 mt-1">
              Executed {fmtTs(rec.executed_at)}
              {rec.execution_result.detail ? ` - ${JSON.stringify(rec.execution_result.detail)}` : ""}
            </p>
          )}
          {rec.execution_result && rec.execution_result.ok === false && (
            <p className="text-[10px] text-red-300/90 mt-1">
              Execution failed: {rec.execution_result.error ?? "unknown error"}
            </p>
          )}
          {rec.applied_at && (
            <p className="text-[10px] text-green-400/80 mt-1">Applied {fmtTs(rec.applied_at)}</p>
          )}
          {rec.rejected_at && (
            <p className="text-[10px] text-sc-dim mt-1">Rejected {fmtTs(rec.rejected_at)}</p>
          )}
          {rec.applied_notes && (
            <p className="text-xs text-sc-dim mt-1 italic">Notes: {rec.applied_notes}</p>
          )}
          {failedToApply && (
            <p className="text-xs text-red-300/90 mt-1">{(apply.error as Error).message}</p>
          )}
        </div>
      </div>
      <div className="flex gap-2 mt-2 items-center">
        {rec.status === "pending" ? (
          <>
            <button
              onClick={() => setShowNotes(!showNotes)}
              className="text-xs text-sc-text-secondary hover:text-white"
            >
              {showNotes ? "Hide notes" : "Add notes"}
            </button>
            <div className="flex-1" />
            <button
              onClick={() => reject.mutate()}
              disabled={reject.isPending}
              className="text-xs px-2 py-1 rounded bg-sc-border-strong text-sc-text-secondary hover:bg-sc-meta disabled:opacity-50"
            >
              Reject
            </button>
            <button
              onClick={() => apply.mutate()}
              disabled={apply.isPending}
              className="text-xs px-2 py-1 rounded bg-green-600 text-white hover:bg-green-500 disabled:opacity-50"
              title={rec.action ? `Runs ${rec.action.type} for real, then marks applied` : "Marks as applied (no automatic change)"}
            >
              {apply.isPending ? "Applying…" : rec.action ? "Apply & Execute" : "Apply"}
            </button>
          </>
        ) : (
          <>
            <div className="flex-1" />
            <button
              onClick={() => reset.mutate()}
              disabled={reset.isPending}
              className="text-xs px-2 py-1 rounded bg-sc-border-strong text-sc-text-secondary hover:bg-sc-meta disabled:opacity-50"
            >
              Reset to pending
            </button>
          </>
        )}
      </div>
      {showNotes && rec.status === "pending" && (
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Optional notes about what was changed..."
          className="w-full mt-2 px-2 py-1 text-xs rounded bg-sc-surface border border-sc-border-strong text-sc-text-secondary"
          rows={2}
        />
      )}
    </div>
  )
}
