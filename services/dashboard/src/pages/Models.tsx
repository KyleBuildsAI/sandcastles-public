import { useState, useMemo, useDeferredValue, memo } from "react"
import { Link } from "react-router-dom"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { X, Star, CheckCircle2, AlertTriangle, HelpCircle, Loader2, Zap, Copy, Check, Search, Image, Video, Mic, Type, LayoutGrid, SlidersHorizontal, ChevronDown, ChevronRight } from "../components/lucide"
import { apiFetch } from "../lib/api"
import { adaptivePageSize } from "../lib/perf"
import { formatDateTime } from "../lib/datetime"
import ModelBadges from "../components/ModelBadges"

interface ModelInfo {
  id: string; name: string; provider: string; litellm_model: string; tier: string
  capabilities: string[]; context_window: number; input_cost_per_million: number
  output_cost_per_million: number; max_tokens: number; latency_tier: string
  fallback: string | null; enabled: boolean
  release_date: string | null
  is_alias: boolean
  favorited: boolean
  is_free?: boolean
  // Migration 065 - per-model connection-test result. NULL when never
  // tested. Drives the HealthBadge + execution-picker filtering.
  health_status?: "working" | "failed" | "skipped" | "unknown" | null
  health_error_category?: string | null
  health_error_message?: string | null
  health_latency_ms?: number | null
  health_tested_at?: string | null
  // Migration 092 - per-model overrides for the chat context-health
  // ring. NULL means "use defaults"; partial objects fall back per
  // missing key. Validated server-side: 0 ≤ green < yellow < red ≤ 100.
  context_health_overrides?: { green?: number; yellow?: number; red?: number } | null
}

interface HealthCheckSingleResult {
  name: string
  status: "working" | "failed"
  latency_ms: number
  error_category: string | null
  error_message: string | null
}

interface HealthCheckBatchResponse {
  tested: number
  results: Array<HealthCheckSingleResult & { registry_name: string }>
  summary: { working: number; failed: number }
}

interface AssistantRef { slug: string; name: string; is_default: boolean; enabled: boolean }
interface RuleRef { id: string; name: string; priority: number; enabled: boolean }
interface UsageStats { calls: number; input_tokens: number; output_tokens: number; cost_usd: number }
interface SystemMapping { system: string; model: string; tier: string }
interface SnapshotRef { fetched_at: string; staged_count: number; skipped_count: number; model_count: number; price_updates: number }
interface PriceChange {
  model_name: string
  prev_input: number | null
  prev_output: number | null
  new_input: number
  new_output: number
  changed_at: string
  source: string
}

interface DashboardResponse {
  models: ModelInfo[]
  assistants_by_model: Record<string, AssistantRef[]>
  routing_rules_by_model: Record<string, RuleRef[]>
  usage_by_model: Record<string, UsageStats>
  system_usage: SystemMapping[]
  litellm_health: "ok" | "error"
  pending_count: number
  last_catalog_refresh: SnapshotRef | null
  resolved_by_name: Record<string, string>
  recent_price_changes: PriceChange[]
}

interface ProviderResult {
  provider: string; ok: boolean; key_present: boolean; skip_reason: string | null
  live_count: number; configured_count: number
  flagged_dead: string[]; new_available: string[]; staged: number
}
interface ProviderRefreshSummary { providers: ProviderResult[]; total_flagged: number; total_staged: number }

interface PendingModel {
  id: string; upstream_id: string; proposed_name: string; provider: string
  proposed_tier: string; proposed_input_cost: number; proposed_output_cost: number
  proposed_context_window: number; proposed_max_tokens: number; proposed_litellm_model: string
  capabilities: string[]; metadata: Record<string, unknown>; status: string; discovered_at: string
  proposed_release_date: string | null
}

const TIER_COLORS: Record<string, string> = {
  fast: "bg-sc-accent/20 text-sc-accent",
  balanced: "bg-yellow-500/20 text-yellow-400",
  frontier: "bg-purple-500/20 text-purple-400",
}

// Provider → display label + section ordering. The Models page now
// renders four top-level categories:
//
//   1. Direct API providers - one collapsible block per brand
//   2. OpenRouter           - separate top-level section
//   3. Local LLMs           - lm_studio rows
//
// Anything outside this map drops into a final "Other" bucket so the
// page never silently swallows a row from a new provider.
const DIRECT_API_PROVIDERS = ["anthropic", "openai", "gemini", "google", "deepseek"] as const
const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  google: "Google Gemini",
  deepseek: "DeepSeek",
  openrouter: "OpenRouter",
  lm_studio: "Local LLMs",
}

function fmtTokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(0)}K`
  return String(n)
}

// 75% input + 25% output is the standard "weighted token" blend
// commonly used to compare LLM prices in a single dollar figure -
// most production traffic skews input-heavy because retrieved
// context dominates the prompt size.
function blendedCost(input: number, output: number): number {
  return input * 0.75 + output * 0.25
}

// Display-only name. The DB still stores `or-claude-opus` so the
// router/fallback chain works, but the user-facing list drops the
// `or-` prefix to reduce noise - provider already shows in the
// pill / section header. Also normalizes the brand-id prefix that
// OR-discovered candidates carry (e.g. `or-anthropic-claude-opus`
// → `anthropic-claude-opus` becomes simply `claude-opus`).
function displayModelName(name: string, provider: string): string {
  if (provider !== "openrouter" || !name.startsWith("or-")) return name
  let stripped = name.slice(3)
  // Drop a leading brand segment that duplicates the provider
  // section header (e.g. `anthropic-claude-opus` under the
  // OpenRouter section is just `claude-opus`).
  const brandPrefixes = ["anthropic-", "openai-", "google-", "deepseek-", "meta-llama-", "qwen-", "mistralai-", "moonshotai-", "x-ai-", "nvidia-", "microsoft-", "cohere-"]
  for (const bp of brandPrefixes) {
    if (stripped.startsWith(bp)) { stripped = stripped.slice(bp.length); break }
  }
  return stripped
}

function fmtReleaseDate(iso: string | null): string {
  if (!iso) return "-"
  // Postgres can serialize a DATE column either as "YYYY-MM-DD" or
  // as a full ISO timestamp ("YYYY-MM-DDT00:00:00.000Z") depending
  // on the pg driver's column-type cast. Slice to the first 10
  // characters so we always render the same US-format date no
  // matter how the value arrived on the wire.
  const ymd = iso.slice(0, 10)
  const parts = ymd.split("-")
  if (parts.length !== 3) return ymd
  const [y, mo, d] = parts
  return `${mo}-${d}-${y}`
}

// Three-tone freshness signal:
//   * green  → released within the last 6 months ("brand new")
//   * yellow → 6-12 months ago ("aging")
//   * red    → more than 12 months ago ("getting old")
//   * default (zinc) → missing date only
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

// Models older than this cutoff are hidden from the main grid by
// default - stale checkpoints crowd out the current generation and
// make the page read as out of date. Rows with no release date are
// kept: absence of a date is not evidence of age. A "show anyway"
// toggle under the grid keeps the hidden rows reachable.
const OLD_MODEL_CUTOFF_MONTHS = 18
function isOlderThanCutoff(iso: string | null): boolean {
  if (!iso) return false
  const parts = iso.slice(0, 10).split("-").map((s) => parseInt(s, 10))
  if (parts.length !== 3 || parts.some((n) => !isFinite(n))) return false
  const [y, mo, d] = parts
  const cutoff = new Date()
  cutoff.setMonth(cutoff.getMonth() - OLD_MODEL_CUTOFF_MONTHS)
  return Date.UTC(y, mo - 1, d) < cutoff.getTime()
}

// Brand logo block. Inline SVG paths are drawn from Simple Icons
// (CC0 public domain). Rendered in muted zinc tones rather than
// official brand colors so the page reads as internal tooling and
// not branded marketing surface.
const BRAND_LOGOS: Record<string, { path: string; bg: string }> = {
  anthropic: {
    // Stylized "A" mark
    path: "M17.3 4h-3.4l5.7 16h3.4L17.3 4zm-7 0L4.6 20H8l1.1-3.2h6L16.3 20h3.4L13.9 4h-3.6zm.2 9.6l1.9-5.4 1.9 5.4h-3.8z",
    bg: "bg-sc-elevated",
  },
  openai: {
    // Six-petal mark approximated
    path: "M22.3 9.6a5.7 5.7 0 0 0-.5-4.7 5.8 5.8 0 0 0-6.2-2.8 5.8 5.8 0 0 0-9.8 2 5.7 5.7 0 0 0-3.8 2.8 5.8 5.8 0 0 0 .7 6.8 5.7 5.7 0 0 0 .5 4.7 5.8 5.8 0 0 0 6.2 2.8 5.8 5.8 0 0 0 9.8-2 5.7 5.7 0 0 0 3.8-2.8 5.8 5.8 0 0 0-.7-6.8zM13.3 21a4.3 4.3 0 0 1-2.7-1l.1-.1 4.6-2.6.1-.2v-6.5l1.9 1.1v5.3a4.3 4.3 0 0 1-4 4zM4.1 17a4.3 4.3 0 0 1-.5-2.9l.1.1 4.6 2.6h.3l5.6-3.2v2.2L9.6 18.5a4.3 4.3 0 0 1-5.5-1.5zm-1.2-9.7a4.3 4.3 0 0 1 2.2-1.9V11l.2.3 5.6 3.2-1.9 1.1-4.6-2.6a4.3 4.3 0 0 1-1.5-5.7zm15.9 3.7L13.2 8 15 6.9l4.6 2.6a4.3 4.3 0 0 1-.7 7.7v-5.4l-.1-.3-5.6-3.2zM20.7 9l-.1-.1-4.5-2.6h-.3l-5.6 3.2V7.3l4.5-2.6a4.3 4.3 0 0 1 6.4 4.4zM9.4 13L7.5 12V6.6a4.3 4.3 0 0 1 7-3.3l-.1.1-4.6 2.6-.1.3V13zm1-2.2l2.5-1.5 2.5 1.5v3l-2.5 1.5-2.5-1.5z",
    bg: "bg-sc-elevated",
  },
  google: {
    // Gemini diamond shape approximated as a rotated square
    path: "M12 2L4 12l8 10 8-10z",
    bg: "bg-sc-elevated",
  },
  gemini: {
    path: "M12 2L4 12l8 10 8-10z",
    bg: "bg-sc-elevated",
  },
  deepseek: {
    // Stylized whale/D mark approximated as a half-disc
    path: "M12 4a8 8 0 1 0 0 16V4z",
    bg: "bg-sc-elevated",
  },
  openrouter: {
    // Routed-arrow mark
    path: "M3 12h12m-4-4l4 4-4 4M19 6v12",
    bg: "bg-sc-elevated",
  },
  lm_studio: {
    // Server-stack glyph
    path: "M3 5h18v4H3zm0 6h18v4H3zm0 6h18v2H3z",
    bg: "bg-sc-elevated",
  },
}

function BrandLogo({ provider, size = 18 }: { provider: string; size?: number }) {
  const meta = BRAND_LOGOS[provider]
  if (!meta) {
    // Fallback: provider initial in a muted square
    return (
      <span
        style={{ width: size, height: size }}
        className="inline-flex items-center justify-center rounded bg-sc-elevated text-sc-text-secondary text-[10px] font-semibold uppercase"
      >
        {provider.charAt(0)}
      </span>
    )
  }
  return (
    <span
      style={{ width: size, height: size }}
      className={`inline-flex items-center justify-center rounded ${meta.bg}`}
    >
      <svg width={size - 4} height={size - 4} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-sc-text-secondary">
        <path d={meta.path} />
      </svg>
    </span>
  )
}

/**
 * Per-model health badge. Three buckets:
 *   * Working - green check, latency in tooltip
 *   * Failed  - red triangle, error category as label, full text in tooltip
 *   * Not tested - gray "?", subtle so an untested fleet doesn't shout
 *
 * "Last tested 3m ago" on the right when there's a recorded test.
 */
function HealthBadge({ m, onTest, isTesting }: {
  m: ModelInfo
  onTest: () => void
  isTesting: boolean
}) {
  const status = m.health_status ?? null
  const [copied, setCopied] = useState(false)
  const tone = status === "working"
    ? "bg-emerald-500/10 text-emerald-300 border-emerald-500/30"
    : status === "failed"
      ? "bg-red-500/10 text-red-300 border-red-500/30"
      : "bg-sc-elevated/60 text-sc-muted border-sc-border-strong"
  const Icon = status === "working" ? CheckCircle2 : status === "failed" ? AlertTriangle : HelpCircle
  const label = status === "working"
    ? "Working"
    : status === "failed"
      ? `Failed: ${(m.health_error_category ?? "unknown_error").replace(/_/g, " ")}`
      : "Not tested"

  const lastTestedRel = m.health_tested_at ? relTime(m.health_tested_at) : null

  // Paste-ready copy payload - name + category + full message + the
  // litellm_model id so the user can grep config.yaml without
  // bouncing back to the dashboard. Used by the per-card Copy button
  // when status === "failed".
  const copyPayload = (): string => {
    const parts = [
      `Model: ${m.name}`,
      `LiteLLM id: ${m.litellm_model ?? "(unknown)"}`,
      `Provider: ${m.provider}`,
      `Category: ${m.health_error_category ?? "unknown_error"}`,
      `Message: ${m.health_error_message ?? "(no message recorded)"}`,
      m.health_tested_at ? `Tested: ${m.health_tested_at}` : "",
    ].filter(Boolean)
    return parts.join("\n")
  }
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(copyPayload())
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch { /* clipboard API unavailable in non-secure contexts */ }
  }

  return (
    <div className="mt-2 mb-2">
      <div className="flex items-center gap-2">
        <span
          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium ${tone}`}
          title={
            status === "working" && m.health_latency_ms != null
              ? `Working - ${m.health_latency_ms}ms`
              : status === "failed" && m.health_error_message
                ? m.health_error_message
                : "No connection test on record. Click Test to send a 'hi' to this model."
          }
        >
          <Icon size={10} strokeWidth={2.5} /> {label}
        </span>
        {lastTestedRel && <span className="text-[10px] text-sc-dim">tested {lastTestedRel}</span>}
        {status === "failed" && (
          <button
            type="button"
            onClick={onCopy}
            title="Copy this error to clipboard (name, category, full message, LiteLLM id) - paste into a chat to debug."
            className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border border-sc-border-strong bg-sc-elevated text-sc-text-secondary hover:bg-sc-border-strong"
          >
            {copied ? <Check size={10} className="text-emerald-400" /> : <Copy size={10} />}
            {copied ? "Copied" : "Copy error"}
          </button>
        )}
        <button
          type="button"
          onClick={onTest}
          disabled={isTesting}
          title="Send a minimal 'hi' message to this model and record the result."
          className="ml-auto inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded border border-sc-border-strong bg-sc-elevated text-sc-text-secondary hover:bg-sc-border-strong disabled:opacity-50"
        >
          {isTesting ? <Loader2 size={10} className="animate-spin" /> : <Zap size={10} />}
          {isTesting ? "Testing…" : "Test"}
        </button>
      </div>
      {/* Visible error message - was hidden in a tooltip that
          disappears on mouse-move and can't be selected. Surface
          the first 200 chars inline so the user actually SEES why
          it failed without hunting. The Copy button above grabs
          the full untruncated payload. */}
      {status === "failed" && m.health_error_message && (
        <div className="mt-1 text-[10px] text-red-300/85 leading-snug break-words">
          {m.health_error_message.length > 200
            ? m.health_error_message.slice(0, 200) + "…"
            : m.health_error_message}
        </div>
      )}
    </div>
  )
}

/**
 * Page-level "Copy all failed errors" button. Dumps every enabled
 * model with health_status='failed' as a paste-friendly text block
 * - name, LiteLLM id, provider, category, full message, tested-at.
 * The textarea-style payload is what the user pastes into a chat
 * to ask "fix these models." Disabled (and hidden) when nothing
 * has failed.
 */
function CopyAllErrorsButton({ models }: { models: ModelInfo[] }) {
  const [copied, setCopied] = useState(false)
  const failed = models.filter((m) => m.health_status === "failed")
  if (failed.length === 0) return null
  const onCopy = async () => {
    const blocks = failed.map((m) => {
      return [
        `Model: ${m.name}`,
        `LiteLLM id: ${m.litellm_model ?? "(unknown)"}`,
        `Provider: ${m.provider}`,
        `Category: ${m.health_error_category ?? "unknown_error"}`,
        `Message: ${m.health_error_message ?? "(no message recorded)"}`,
        m.health_tested_at ? `Tested: ${m.health_tested_at}` : "",
      ].filter(Boolean).join("\n")
    })
    const header = `${failed.length} failed model${failed.length === 1 ? "" : "s"} (copied ${new Date().toISOString()}):\n`
    try {
      await navigator.clipboard.writeText(header + "\n" + blocks.join("\n\n---\n\n"))
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch { /* clipboard API unavailable */ }
  }
  return (
    <button
      onClick={onCopy}
      title={`Copy every failed model's full error to clipboard (${failed.length} model${failed.length === 1 ? "" : "s"}). Paste into a chat or issue tracker to debug.`}
      className="text-xs px-3 py-1.5 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-bright hover:bg-sc-border-strong inline-flex items-center gap-1.5"
    >
      {copied ? <Check size={11} className="text-emerald-400" /> : <Copy size={11} />}
      {copied ? "Copied" : `Copy all errors (${failed.length})`}
    </button>
  )
}

function relTime(iso: string): string {
  const t = new Date(iso).getTime()
  if (!isFinite(t)) return ""
  const diff = Date.now() - t
  if (diff < 60_000) return "just now"
  const m = Math.floor(diff / 60_000)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.floor(h / 24)
  return `${d}d ago`
}

// Inline editor for the chat context-health ring's per-model
// thresholds. Collapsed it just shows "defaults" or "G30/Y65/R100".
// Click to expand, edit the three numbers, save or clear-to-defaults.
// Server validates 0 ≤ green < yellow < red ≤ 100; we mirror the
// constraint client-side so the user gets immediate feedback before
// the round-trip.
//
// Below the threshold editor we surface the model's last calibration
// probe (if any) and a "Calibrate" button that kicks off a fresh run.
// The probe makes real cloud calls so it's gated behind a cost-
// confirmation dialog - the user always sees the estimate before
// committing.
const DEFAULT_OVERRIDES = { green: 25, yellow: 60, red: 100 }

interface CalibrationRunRow {
  id: string
  model_name: string
  status: "pending" | "running" | "complete" | "error"
  test_size_tokens_low: number
  test_size_tokens_high: number
  trials_per_size: number
  accuracy_low: string | number | null
  accuracy_high: string | number | null
  cost_estimate_usd: string | number | null
  cost_actual_usd: string | number | null
  error_message: string | null
  created_at: string
  completed_at: string | null
}

function fmtPct(n: string | number | null): string {
  if (n === null) return "-"
  const v = typeof n === "string" ? parseFloat(n) : n
  if (!Number.isFinite(v)) return "-"
  return `${Math.round(v * 100)}%`
}

function fmtRelative(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime()
  if (ms < 60_000) return "just now"
  const m = Math.floor(ms / 60_000)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

function ContextHealthOverridesEditor({ m }: { m: ModelInfo }) {
  const qc = useQueryClient()
  const initial = m.context_health_overrides ?? null
  const [open, setOpen] = useState(false)
  const [green, setGreen] = useState<number>(initial?.green ?? DEFAULT_OVERRIDES.green)
  const [yellow, setYellow] = useState<number>(initial?.yellow ?? DEFAULT_OVERRIDES.yellow)
  const [red, setRed] = useState<number>(initial?.red ?? DEFAULT_OVERRIDES.red)
  const [calibrateConfirm, setCalibrateConfirm] = useState<{ estimate: number } | null>(null)

  // Pull the most recent calibration run for this model. Polled while
  // any run is pending/running so the inline status updates without
  // a manual refresh.
  const { data: calibData } = useQuery({
    queryKey: ["calibration-runs", m.name],
    queryFn: () => apiFetch<{ runs: CalibrationRunRow[] }>(
      `/v1/meta-harness/context-health-calibration?model=${encodeURIComponent(m.name)}`,
    ),
    enabled: open,
    refetchInterval: (q) => {
      const runs = (q.state.data as { runs: CalibrationRunRow[] } | undefined)?.runs ?? []
      const inFlight = runs.some((r) => r.status === "pending" || r.status === "running")
      return inFlight ? 3_000 : false
    },
  })
  const latestRun = calibData?.runs[0]

  // Cost-estimate fetch - uses a default test plan: 4K vs min(64K, ½ ctx)
  // at 3 trials. Sensible starting point that won't burn $20 on the
  // first click but still produces a meaningful low/high contrast.
  const probePlan = {
    test_size_low: Math.min(4_000, Math.floor(m.context_window / 4)),
    test_size_high: Math.min(64_000, Math.floor(m.context_window / 2)),
    trials_per_size: 3,
  }

  const startCalibrate = useMutation({
    mutationFn: async () => {
      const est = await apiFetch<{ estimated_cost_usd: number }>(
        "/v1/meta-harness/context-health-calibration/estimate",
        {
          method: "POST",
          body: JSON.stringify({ model_name: m.name, ...probePlan }),
        },
      )
      setCalibrateConfirm({ estimate: est.estimated_cost_usd })
    },
  })

  const confirmCalibrate = useMutation({
    mutationFn: () =>
      apiFetch("/v1/meta-harness/context-health-calibration", {
        method: "POST",
        body: JSON.stringify({
          model_name: m.name,
          ...probePlan,
          acknowledged_cost_usd: calibrateConfirm?.estimate ?? 0,
        }),
      }),
    onSuccess: () => {
      setCalibrateConfirm(null)
      qc.invalidateQueries({ queryKey: ["calibration-runs", m.name] })
    },
  })

  const save = useMutation({
    mutationFn: (overrides: { green: number; yellow: number; red: number } | null) =>
      apiFetch(`/v1/models/${encodeURIComponent(m.name)}`, {
        method: "PATCH",
        body: JSON.stringify({ context_health_overrides: overrides }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["models-dashboard"] })
      qc.invalidateQueries({ queryKey: ["models"] })
      setOpen(false)
    },
  })

  const orderingValid = green < yellow && yellow < red
  const inRange = [green, yellow, red].every((n) => Number.isFinite(n) && n >= 0 && n <= 100)
  const canSave = orderingValid && inRange

  const summary = initial
    ? `G${initial.green ?? DEFAULT_OVERRIDES.green}/Y${initial.yellow ?? DEFAULT_OVERRIDES.yellow}/R${initial.red ?? DEFAULT_OVERRIDES.red}`
    : "defaults (25/60/100)"

  return (
    <div className="border-t border-sc-border pt-2 mb-2">
      <button
        onClick={() => setOpen((v) => !v)}
        className="text-[10px] text-sc-dim hover:text-sc-text-secondary transition-colors"
        title="Per-model thresholds for the chat context-health ring"
      >
        Health thresholds: <span className="text-sc-text-secondary">{summary}</span> {open ? "▾" : "▸"}
      </button>
      {open && (
        <div className="mt-2 space-y-2">
          <div className="flex items-center gap-2 text-[10px]">
            <label className="flex items-center gap-1">
              <span className="text-emerald-400 w-3">G</span>
              <input
                type="number" min={0} max={100} value={green}
                onChange={(e) => setGreen(parseInt(e.target.value || "0", 10))}
                className="w-12 px-1 py-0.5 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-bright text-center"
              />
            </label>
            <label className="flex items-center gap-1">
              <span className="text-amber-400 w-3">Y</span>
              <input
                type="number" min={0} max={100} value={yellow}
                onChange={(e) => setYellow(parseInt(e.target.value || "0", 10))}
                className="w-12 px-1 py-0.5 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-bright text-center"
              />
            </label>
            <label className="flex items-center gap-1">
              <span className="text-red-400 w-3">R</span>
              <input
                type="number" min={0} max={100} value={red}
                onChange={(e) => setRed(parseInt(e.target.value || "0", 10))}
                className="w-12 px-1 py-0.5 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-bright text-center"
              />
            </label>
            <span className="text-sc-meta">%</span>
          </div>
          {!canSave && (
            <div className="text-[10px] text-amber-400">
              {!inRange ? "Each value must be 0-100." : "Need green < yellow < red."}
            </div>
          )}
          <div className="flex gap-2">
            <button
              onClick={() => save.mutate({ green, yellow, red })}
              disabled={!canSave || save.isPending}
              className="px-2 py-1 text-[10px] rounded bg-emerald-700/30 text-emerald-300 border border-emerald-700/50 hover:bg-emerald-700/50 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {save.isPending ? "…" : "Save"}
            </button>
            <button
              onClick={() => save.mutate(null)}
              disabled={save.isPending || !initial}
              className="px-2 py-1 text-[10px] rounded bg-sc-elevated text-sc-muted border border-sc-border-strong hover:bg-sc-border-strong disabled:opacity-50 disabled:cursor-not-allowed"
              title="Revert to default thresholds (25/60/100)"
            >
              Reset
            </button>
          </div>

          <div className="border-t border-sc-border pt-2 space-y-1.5">
            <div className="text-[10px] text-sc-dim flex items-center justify-between">
              <span>Calibration probe</span>
              <button
                onClick={() => startCalibrate.mutate()}
                disabled={startCalibrate.isPending || (latestRun?.status === "running") || (latestRun?.status === "pending")}
                className="px-2 py-0.5 text-[10px] rounded bg-amber-700/30 text-amber-300 border border-amber-700/50 hover:bg-amber-700/50 disabled:opacity-50 disabled:cursor-not-allowed"
                title="Run a memory probe at two fill levels - costs real cloud calls"
              >
                {startCalibrate.isPending ? "…" : (latestRun?.status === "running" || latestRun?.status === "pending") ? "Running…" : "Calibrate"}
              </button>
            </div>
            {!latestRun && (
              <div className="text-[10px] text-sc-meta italic">No probes yet</div>
            )}
            {latestRun && latestRun.status === "complete" && (
              <div className="text-[10px] text-sc-muted">
                Last probe ({fmtRelative(latestRun.completed_at ?? latestRun.created_at)}):{" "}
                <span className="text-emerald-300">{fmtPct(latestRun.accuracy_low)}</span>
                {" recall at "}{fmtTokens(latestRun.test_size_tokens_low)}
                {" → "}
                <span className="text-amber-300">{fmtPct(latestRun.accuracy_high)}</span>
                {" at "}{fmtTokens(latestRun.test_size_tokens_high)}
                {latestRun.cost_actual_usd !== null && (
                  <span className="text-sc-meta"> · ${Number(latestRun.cost_actual_usd).toFixed(4)}</span>
                )}
              </div>
            )}
            {latestRun && (latestRun.status === "running" || latestRun.status === "pending") && (
              <div className="text-[10px] text-amber-400">Running probe at {fmtTokens(latestRun.test_size_tokens_low)} / {fmtTokens(latestRun.test_size_tokens_high)}…</div>
            )}
            {latestRun && latestRun.status === "error" && (
              <div className="text-[10px] text-red-400" title={latestRun.error_message ?? undefined}>
                Last probe failed
              </div>
            )}
          </div>
        </div>
      )}
      {calibrateConfirm && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setCalibrateConfirm(null)}>
          <div className="bg-sc-surface border border-sc-border-strong rounded-lg p-4 max-w-sm w-full mx-4" onClick={(e) => e.stopPropagation()}>
            <div className="text-sm text-sc-text-bright font-medium mb-2">Run calibration probe?</div>
            <div className="text-xs text-sc-muted mb-3 space-y-1">
              <div>Model: <span className="text-sc-text-bright">{m.name}</span></div>
              <div>Probe sizes: {fmtTokens(probePlan.test_size_low)} / {fmtTokens(probePlan.test_size_high)} (×{probePlan.trials_per_size} trials each)</div>
              <div>Estimated cost: <span className="text-amber-300">${calibrateConfirm.estimate.toFixed(4)}</span></div>
            </div>
            <div className="flex gap-2 justify-end">
              <button
                onClick={() => setCalibrateConfirm(null)}
                disabled={confirmCalibrate.isPending}
                className="px-3 py-1.5 text-xs rounded bg-sc-elevated text-sc-text-secondary border border-sc-border-strong hover:bg-sc-border-strong"
              >
                Cancel
              </button>
              <button
                onClick={() => confirmCalibrate.mutate()}
                disabled={confirmCalibrate.isPending}
                className="px-3 py-1.5 text-xs rounded bg-amber-700/40 text-amber-200 border border-amber-700 hover:bg-amber-700/60 disabled:opacity-50"
              >
                {confirmCalibrate.isPending ? "Starting…" : "Run probe"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// memo: with ~340 rows, re-rendering every card on each search keystroke
// (or any parent state change) was a major source of the Models-page
// lag. Props are primitives/stable refs, so memo skips cards whose data
// didn't change; only the cards entering/leaving the filtered set repaint.
const ModelCard = memo(function ModelCard({ m, usage, assistants, priceChange, bulkActiveName }: {
  m: ModelInfo
  usage: UsageStats | undefined
  assistants: AssistantRef[]
  priceChange?: PriceChange
  // When the page-level "Test all" walk is running, the parent passes
  // the name of the model currently being probed. We OR it into the
  // per-row spinner so the row lights up as the walk reaches it.
  bulkActiveName?: string | null
}) {
  const qc = useQueryClient()

  // Patch ONE model in the dashboard cache in place, preserving every other
  // model object BY REFERENCE. That is what keeps memo(ModelCard) working:
  // a full refetch replaces all ~340 objects, so every visible card gets a new
  // `m` prop and re-renders + repaints (heavy on a big list). An in-place
  // patch only changes the one toggled row, so only that card re-renders.
  const patchModelInCache = (name: string, patch: Partial<ModelInfo>) => {
    qc.setQueryData<DashboardResponse>(["models-dashboard"], (old) =>
      old ? { ...old, models: old.models.map((x) => (x.name === name ? { ...x, ...patch } : x)) } : old,
    )
  }
  // Every surface fetches models under its own query key (models-plain,
  // models-for-wizard, models-harness, models-multi-agents, models-synth,
  // models-widgets, models-for-*-generate, ...). Favoriting/enabling here
  // must refresh ALL of them or the change won't show until their staleTime
  // lapses - that was the "I added a model but it didn't appear" bug. The
  // big models-dashboard cache is patched in place separately, so exclude it
  // to avoid a heavy refetch.
  const invalidateSelectors = () => {
    qc.invalidateQueries({
      predicate: (query) => {
        const key = query.queryKey[0]
        return typeof key === "string" && key.startsWith("models") && key !== "models-dashboard"
      },
    })
  }

  const disable = useMutation({
    mutationFn: () =>
      apiFetch<{ name: string; enabled: boolean; warnings: string[] }>(`/v1/models/${encodeURIComponent(m.name)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled: false }),
      }),
    onSuccess: (data) => {
      patchModelInCache(m.name, { enabled: false })
      invalidateSelectors()
      if (data.warnings.length > 0) {
        // eslint-disable-next-line no-alert
        window.alert(data.warnings.join("\n"))
      }
    },
  })

  const toggleFavorite = useMutation({
    mutationFn: (next: boolean) =>
      apiFetch(`/v1/models/${encodeURIComponent(m.name)}`, {
        method: "PATCH",
        body: JSON.stringify({ favorited: next }),
      }),
    onSuccess: (_data, next) => {
      patchModelInCache(m.name, { favorited: next })
      invalidateSelectors()
    },
  })

  // Single-row health check - POSTs a minimal "hi" through the same
  // funnel real calls use, persists the result, and patches the single row
  // (badge + picker filtering) without refetching the whole dashboard.
  const testHealth = useMutation({
    mutationFn: () =>
      apiFetch<HealthCheckSingleResult>(`/v1/models/${encodeURIComponent(m.name)}/health-check`, {
        method: "POST",
      }),
    onSuccess: (data) => {
      patchModelInCache(m.name, {
        health_status: data.status,
        health_latency_ms: data.latency_ms,
        health_error_category: data.error_category,
        health_error_message: data.error_message,
        health_tested_at: new Date().toISOString(),
      })
      invalidateSelectors()
    },
  })

  return (
    <div className="group relative p-4 rounded-lg border border-sc-border-strong bg-sc-surface">
      {/* Disable X - pulled out of the title row and pinned to the
          top-right corner so a long model name can never push it
          off-card. Threshold for the wrapping problem was 30 chars
          (3-col grid card content width ~302px, ~9px per character);
          the absolute layout removes the need for any conditional. */}
      <button
        onClick={() => disable.mutate()}
        disabled={disable.isPending}
        title="Disable this model - moves to the Disabled list, where it can be re-enabled by approval"
        aria-label="Disable model"
        className="absolute top-3 right-3 opacity-0 group-hover:opacity-100 inline-flex items-center justify-center w-[18px] h-[18px] rounded-full border border-sc-border-strong text-sc-dim hover:bg-red-900/40 hover:border-red-700 hover:text-red-300 transition-all disabled:opacity-50"
      >
        <X size={10} strokeWidth={2.5} />
      </button>
      {/* Title row - pad the right side so a wrapping name's last
          line doesn't visually collide with the absolute X. */}
      <div className="flex items-start gap-2 mb-2 flex-wrap pr-7">
        {/* Favorite - sits in front of the model name. Always
            visible as a muted outline; fills amber once on. */}
        <button
          onClick={() => toggleFavorite.mutate(!m.favorited)}
          disabled={toggleFavorite.isPending}
          title={m.favorited ? "Unfavorite" : "Favorite - pins this model to the top of every selector"}
          aria-label={m.favorited ? "Unfavorite model" : "Favorite model"}
          className={`mt-1 inline-flex items-center justify-center transition-colors disabled:opacity-50 ${
            m.favorited
              ? "text-amber-400 hover:text-amber-300"
              : "text-sc-meta hover:text-amber-300"
          }`}
        >
          <Star size={16} strokeWidth={2} fill={m.favorited ? "currentColor" : "none"} />
        </button>
        <span className="text-base font-semibold text-white break-all min-w-0 flex-1">{displayModelName(m.name, m.provider)}</span>
      </div>

      {/* At-a-glance capability badges (shared engine - same pills as chat) */}
      <div className="mb-2"><ModelBadges model={m.name} max={4} /></div>

      {m.provider !== "lm_studio" && (
        <div className="text-xs text-sc-dim mb-2">
          ${m.input_cost_per_million.toFixed(2)} / 1M in · ${m.output_cost_per_million.toFixed(2)} / 1M out
          <span className="text-sc-muted"> · ${blendedCost(m.input_cost_per_million, m.output_cost_per_million).toFixed(2)} / 1M blended</span>
          {m.is_free && <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-medium tracking-wide">Free</span>}
        </div>
      )}
      {priceChange && priceChange.prev_input !== null && priceChange.prev_output !== null && (() => {
        const prevBlended = blendedCost(priceChange.prev_input, priceChange.prev_output)
        const newBlended = blendedCost(priceChange.new_input, priceChange.new_output)
        const dropped = newBlended < prevBlended
        return (
          <div className={`text-[10px] mb-2 ${dropped ? "text-emerald-300" : "text-amber-300"}`}>
            {dropped ? "↓" : "↑"} price {dropped ? "dropped" : "rose"} {fmtReleaseDate(priceChange.changed_at.slice(0, 10))} (from ${prevBlended.toFixed(2)} to ${newBlended.toFixed(2)} blended)
          </div>
        )
      })()}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-sc-dim mb-2">
        <span className={`shrink-0 px-1.5 py-0.5 rounded capitalize ${TIER_COLORS[m.tier] ?? "bg-sc-border-strong text-sc-text-secondary"}`}>{m.tier}</span>
        <span>released: <span className={releaseDateToneClass(m.release_date)}>{fmtReleaseDate(m.release_date)}</span></span>
        <span>ctx: {fmtTokens(m.context_window)}</span>
        <span>max: {fmtTokens(m.max_tokens)}</span>
        {m.fallback && <span>fallback: {m.fallback}</span>}
      </div>

      <div className="flex flex-wrap gap-1 mb-3">
        {m.capabilities.map((c) => (
          <span key={c} className="px-1.5 py-0.5 rounded bg-sc-elevated text-sc-dim text-[10px]">{c}</span>
        ))}
      </div>

      <HealthBadge
        m={m}
        onTest={() => testHealth.mutate()}
        isTesting={testHealth.isPending || bulkActiveName === m.name}
      />

      <ContextHealthOverridesEditor m={m} />

      {usage ? (
        <div className="text-xs text-sc-muted border-t border-sc-border pt-2 mb-2">
          <span className="text-sc-text-secondary font-medium">{usage.calls}</span> calls ·{" "}
          <span className="text-sc-text-secondary">${usage.cost_usd.toFixed(4)}</span> ·{" "}
          {fmtTokens(usage.input_tokens)} in / {fmtTokens(usage.output_tokens)} out
        </div>
      ) : (
        <div className="text-xs text-sc-meta border-t border-sc-border pt-2 mb-2 italic">No usage (30d)</div>
      )}

      {assistants.length > 0 ? (
        <div className="text-[10px] text-sc-dim">
          {assistants.map((a) => (
            <span key={a.slug} className={`inline-block mr-2 ${a.enabled ? "" : "opacity-50"}`}>
              @{a.slug}{a.is_default ? " ⭐" : ""}
            </span>
          ))}
        </div>
      ) : (
        <div className="text-[10px] text-sc-meta italic">No assistants</div>
      )}
    </div>
  )
})

// Stable empty array so ModelCard's `assistants` prop keeps a constant
// reference for the (many) models with no assistants - an inline `?? []`
// minted a new array every render and defeated memo(ModelCard), re-rendering
// every card on each search keystroke.
const NO_ASSISTANTS: AssistantRef[] = []

function ProviderSection({
  label, providerKey, models, usageByModel, assistantsByModel, priceChangesByName, totalSpend, bulkActiveName,
}: {
  label: string
  providerKey: string | null
  models: ModelInfo[]
  usageByModel: Record<string, UsageStats>
  assistantsByModel: Record<string, AssistantRef[]>
  priceChangesByName: Record<string, PriceChange>
  totalSpend: number
  bulkActiveName?: string | null
}) {
  // Window the card grid so a provider with hundreds of models doesn't mount
  // hundreds of cards at once (the main source of Models-page lag).
  const [visible, setVisible] = useState(() => adaptivePageSize(24))
  if (models.length === 0) return null
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between border-b border-sc-border pb-1.5">
        <div className="flex items-center gap-2">
          {providerKey && <BrandLogo provider={providerKey} />}
          <h2 className="text-sm font-semibold text-sc-text-bright">{label}</h2>
          <span className="text-xs text-sc-dim">
            · {models.length} model{models.length === 1 ? "" : "s"} · 30d spend ${totalSpend.toFixed(4)}
          </span>
        </div>
      </div>
      <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-3">
        {models.slice(0, visible).map((m) => (
          <ModelCard
            key={m.id}
            m={m}
            usage={usageByModel[m.name]}
            assistants={assistantsByModel[m.name] ?? NO_ASSISTANTS}
            priceChange={priceChangesByName[m.name]}
            bulkActiveName={bulkActiveName}
          />
        ))}
      </div>
      {models.length > visible && (
        <button
          onClick={() => setVisible((v) => v + adaptivePageSize(24))}
          className="w-full py-2 rounded-lg border border-sc-border text-xs text-sc-muted hover:text-sc-text hover:bg-sc-hover transition-colors"
        >
          Show {models.length - visible} more
        </button>
      )}
    </div>
  )
}

// ─── Modality: text/chat vs media (image / video / voice) ───────────────────
type Modality = "all" | "text" | "image" | "video" | "voice"
const MEDIA_MODALITIES: Modality[] = ["image", "video", "voice"]
const MODALITY_META: Record<Modality, { label: string; icon: typeof Image }> = {
  all: { label: "All", icon: LayoutGrid },
  text: { label: "Text", icon: Type },
  image: { label: "Image", icon: Image },
  video: { label: "Video", icon: Video },
  voice: { label: "Voice", icon: Mic },
}
function modelHasModality(m: ModelInfo, mod: Modality): boolean {
  const caps = m.capabilities || []
  switch (mod) {
    case "all": return true
    case "image": return caps.includes("image_generation") || caps.includes("image")
    case "video": return caps.includes("video")
    case "voice": return caps.includes("audio") || caps.includes("voice")
    case "text": return caps.includes("text") || caps.includes("chat")
  }
}

// Compact card for the Image/Video/Voice tabs. These models are mostly disabled
// by default, so this view intentionally shows enabled AND available ones with a
// one-click enable toggle - the whole point is to SEE and turn on media models.
// A real media generator (image/video/voice), from the media_models table.
interface MediaModel {
  id: string
  modality: string
  name: string
  label: string
  provider: string
  description: string | null
  requires_env: string[]
  enabled: boolean
  favorited: boolean
  configured: boolean
}

const MediaModelCard = memo(function MediaModelCard({ m, modality }: { m: MediaModel; modality: Modality }) {
  const qc = useQueryClient()
  const patch = useMutation({
    mutationFn: (body: { enabled?: boolean; favorited?: boolean }) =>
      apiFetch<MediaModel>(`/v1/media-models/${m.id}`, { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: (updated) => qc.setQueryData<{ models: MediaModel[] }>(["media-models", modality], (old) =>
      old ? { ...old, models: old.models.map((x) => (x.id === m.id ? { ...x, ...updated } : x)) } : old),
  })
  // Mirrors the text ModelCard layout: same wrapper, a star + name title row,
  // a [10px] meta row of badges, and capability-style chips - so the Image /
  // Video / Voice tabs read identically to the Text tab.
  return (
    <div className={`group relative p-4 rounded-lg border border-sc-border-strong bg-sc-surface ${m.enabled ? "" : "opacity-60"}`}>
      {/* Enable toggle - pinned top-right, mirroring the text card's disable X. */}
      <button
        onClick={() => patch.mutate({ enabled: !m.enabled })}
        disabled={patch.isPending}
        title={m.enabled ? "Enabled - click to turn off" : "Enable this model"}
        aria-label={m.enabled ? "Disable model" : "Enable model"}
        className={`absolute top-3 right-3 text-[10px] px-2 py-0.5 rounded-full border transition-colors disabled:opacity-50 ${m.enabled ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30" : "border-sc-border-strong text-sc-dim hover:bg-sc-hover"}`}
      >
        {patch.isPending ? "…" : m.enabled ? "On" : "Enable"}
      </button>

      {/* Title row - star + name, matching the text card. */}
      <div className="flex items-start gap-2 mb-2 flex-wrap pr-14">
        <button
          onClick={() => patch.mutate({ favorited: !m.favorited })}
          disabled={patch.isPending}
          title={m.favorited ? "Unfavorite" : "Favorite - marks this as the preferred generator"}
          aria-label={m.favorited ? "Unfavorite model" : "Favorite model"}
          className={`mt-1 inline-flex items-center justify-center transition-colors disabled:opacity-50 ${m.favorited ? "text-amber-400 hover:text-amber-300" : "text-sc-meta hover:text-amber-300"}`}
        >
          <Star size={16} strokeWidth={2} fill={m.favorited ? "currentColor" : "none"} />
        </button>
        <span className="text-base font-semibold text-white break-all min-w-0 flex-1">{m.label}</span>
      </div>

      {m.description && <div className="text-xs text-sc-dim mb-2">{m.description}</div>}

      {/* Meta row - provider badge + model id + configured state, in the text
          card's [10px] style. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-sc-dim mb-2">
        <span className="shrink-0 px-1.5 py-0.5 rounded capitalize bg-sc-border-strong text-sc-text-secondary">{PROVIDER_LABELS[m.provider] ?? m.provider}</span>
        <span>model: <span className="font-mono text-sc-muted">{m.name}</span></span>
        {m.configured
          ? <span className="text-emerald-300">configured</span>
          : <span className="text-amber-300">needs {m.requires_env.join(" + ")}</span>}
      </div>

      {/* Required keys as chips - matching the capability chips on text cards. */}
      <div className="flex flex-wrap gap-1">
        {m.requires_env.map((k) => (
          <span key={k} className="px-1.5 py-0.5 rounded bg-sc-elevated text-sc-dim text-[10px] font-mono">{k}</span>
        ))}
      </div>
    </div>
  )
})

function MediaModelsView({ modality }: { modality: Modality }) {
  const { data, isLoading } = useQuery({
    queryKey: ["media-models", modality],
    queryFn: () => apiFetch<{ models: MediaModel[] }>(`/v1/media-models?modality=${modality}`),
  })
  const rows = data?.models ?? []
  const label = MODALITY_META[modality].label
  const onCount = rows.filter((r) => r.enabled).length
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between border-b border-sc-border pb-1.5">
        <h2 className="text-sm font-semibold text-sc-text-bright">{label} models</h2>
        <span className="text-xs text-sc-dim">{onCount} on · {rows.length} available</span>
      </div>
      {isLoading ? (
        <div className="text-xs text-sc-muted flex items-center gap-2 py-4"><Loader2 size={13} className="animate-spin" /> Loading…</div>
      ) : rows.length === 0 ? (
        <div className="text-sm text-sc-dim py-6 text-center rounded-lg border border-dashed border-sc-border">
          No {label.toLowerCase()} generators registered.
        </div>
      ) : (
        <>
          <p className="text-[11px] text-sc-dim">
            The real {label.toLowerCase()} generators SandCastles uses. Star one to mark it preferred; toggle to enable or disable.
          </p>
          <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-3">
            {rows.map((m) => <MediaModelCard key={m.id} m={m} modality={modality} />)}
          </div>
        </>
      )}
    </div>
  )
}


function PendingPanel({ pendingCount, onChange }: { pendingCount: number; onChange: () => void }) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  // Bulk-approve progress. When non-null, individual approve/reject
  // buttons are disabled to avoid conflicting writes.
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null)

  const { data, isLoading } = useQuery({
    queryKey: ["models-pending"],
    queryFn: () => apiFetch<{ pending: PendingModel[] }>("/v1/models/pending"),
    enabled: open,
  })

  // Per-item mutations only invalidate the lightweight pending list
  // - NOT models-dashboard, which refetches the entire 68-row
  // payload + usage stats and was the per-click lag source. The
  // dashboard re-renders the new state when the panel re-opens or
  // the page is refreshed; the small "Pending models (N)" badge
  // staying stale for a few seconds isn't load-bearing.
  const approve = useMutation({
    mutationFn: (id: string) => apiFetch<{ approved: boolean; name: string }>(`/v1/models/pending/${id}/approve`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["models-pending"] }),
  })
  const reject = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/models/pending/${id}/reject`, { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["models-pending"] }),
  })

  // ── Bulk approve (≤ 6 months) ────────────────────────────────────────
  // Sequential processing with a deliberate 250ms gap between calls.
  // The pacing keeps the API + DB calm and lets the UI stay
  // responsive - no batch-of-100 thundering herd, no per-call
  // dashboard re-render storm. A single end-of-run invalidation
  // updates every consumer.
  function isWithinSixMonths(iso: string | null): boolean {
    if (!iso) return false
    const parts = iso.slice(0, 10).split("-").map((s) => parseInt(s, 10))
    if (parts.length !== 3 || parts.some((n) => !isFinite(n))) return false
    const [y, mo, d] = parts
    const releaseTime = Date.UTC(y, mo - 1, d)
    const sixMonthsAgo = new Date()
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6)
    return releaseTime >= sixMonthsAgo.getTime()
  }

  // Approve a list of pending models one at a time. Each failure is
  // RETRIED once (the old loop silently swallowed failures, which is
  // why "Apply all" sometimes left models behind), and any that still
  // fail are reported by name so nothing is dropped silently.
  async function approveList(list: PendingModel[], label: string) {
    if (list.length === 0) {
      window.alert(`No pending models ${label}.`)
      return
    }
    if (!window.confirm(`Approve ${list.length} model${list.length === 1 ? "" : "s"} ${label}?\n\nProcessed one at a time at ~4 per second to avoid lag (~${Math.ceil(list.length / 4)}s total).`)) return

    setBulkProgress({ done: 0, total: list.length })
    const failed: PendingModel[] = []
    for (let i = 0; i < list.length; i++) {
      let ok = false
      try {
        await apiFetch(`/v1/models/pending/${list[i].id}/approve`, { method: "POST" })
        ok = true
      } catch { /* retry once below */ }
      if (!ok) {
        await new Promise((r) => setTimeout(r, 400))
        try {
          await apiFetch(`/v1/models/pending/${list[i].id}/approve`, { method: "POST" })
          ok = true
        } catch { /* record as failed */ }
      }
      if (!ok) failed.push(list[i])
      setBulkProgress({ done: i + 1, total: list.length })
      if (i < list.length - 1) await new Promise((r) => setTimeout(r, 250))
    }

    // Single bulk invalidation across every consumer at the end.
    qc.invalidateQueries({ queryKey: ["models-pending"] })
    qc.invalidateQueries({ queryKey: ["models-dashboard"] })
    qc.invalidateQueries({ queryKey: ["models-for-draw-generate"] })
    qc.invalidateQueries({ queryKey: ["models-for-schedule-generate"] })
    qc.invalidateQueries({ queryKey: ["models-for-workflow-generate"] })
    onChange()
    setBulkProgress(null)

    if (failed.length > 0) {
      const names = failed.slice(0, 20).map((f) => `• ${displayModelName(f.proposed_name, f.provider)}`).join("\n")
      const more = failed.length > 20 ? `\n…and ${failed.length - 20} more` : ""
      window.alert(`Approved ${list.length - failed.length} of ${list.length}. ${failed.length} still failed:\n\n${names}${more}\n\nClick the button again to retry them.`)
    }
  }
  const approveAllRecent = () => approveList((data?.pending ?? []).filter((p) => isWithinSixMonths(p.proposed_release_date)), "released in the last 6 months")
  const approveAllPending = () => approveList(data?.pending ?? [], "(every pending model)")

  const recentCount = (data?.pending ?? []).filter((p) => isWithinSixMonths(p.proposed_release_date)).length
  const isBulkRunning = bulkProgress !== null

  if (pendingCount === 0) return null

  return (
    <div className="p-4 rounded-lg border border-amber-700/40 bg-amber-900/10">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-sm font-medium text-amber-200">
            Pending models ({pendingCount})
          </h2>
          <p className="text-xs text-amber-100/60 mt-0.5">
            Discovered by the biweekly OpenRouter catalog refresher. Approve to add to model_registry, reject to dismiss.
          </p>
        </div>
        <button
          onClick={() => setOpen(!open)}
          className="text-xs px-2.5 py-1 rounded bg-amber-700/30 text-amber-100 hover:bg-amber-700/40"
        >
          {open ? "Hide" : "Review"}
        </button>
      </div>

      {open && (
        <div className="mt-3 space-y-2">
          {/* Bulk-approve toolbar. Two actions: everything pending, or
              just the last-6-months subset. Both retry failures once and
              report anything that still didn't apply. */}
          {data && data.pending.length > 0 && (
            <div className="flex items-center justify-between gap-3 p-2 rounded bg-emerald-900/20 border border-emerald-700/30">
              <div className="text-[11px] text-emerald-100/80">
                {isBulkRunning ? (
                  <span>Approving {bulkProgress!.done} of {bulkProgress!.total}…</span>
                ) : (
                  <span>{data.pending.length} pending{recentCount > 0 ? ` · ${recentCount} from the last 6 months` : ""}</span>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {recentCount > 0 && recentCount < data.pending.length && (
                  <button
                    onClick={approveAllRecent}
                    disabled={isBulkRunning}
                    className="text-[11px] px-3 py-1 rounded bg-emerald-700/20 border border-emerald-700/40 text-emerald-100 hover:bg-emerald-700/40 disabled:opacity-50 whitespace-nowrap"
                  >
                    Last 6 months ({recentCount})
                  </button>
                )}
                <button
                  onClick={approveAllPending}
                  disabled={isBulkRunning}
                  className="text-[11px] px-3 py-1 rounded bg-emerald-700/40 border border-emerald-700/60 text-emerald-100 hover:bg-emerald-700/60 disabled:opacity-50 whitespace-nowrap"
                >
                  {isBulkRunning ? "Working…" : `Approve all (${data.pending.length})`}
                </button>
              </div>
            </div>
          )}
          {isLoading && <div className="text-xs text-sc-dim animate-pulse">Loading…</div>}
          {data?.pending.map((p) => (
            <div key={p.id} className="flex items-center justify-between gap-3 p-2 rounded bg-sc-surface border border-sc-border">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm text-sc-text-bright font-medium break-all min-w-0">{displayModelName(p.proposed_name, p.provider)}</span>
                  <span className="text-[10px] text-sc-dim font-mono break-all min-w-0">{p.upstream_id}</span>
                </div>
                {(() => {
                  const isFree = p.proposed_input_cost === 0 && p.proposed_output_cost === 0
                  return (
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-sc-dim mt-0.5">
                      <span className={`shrink-0 px-1.5 py-0.5 rounded capitalize ${TIER_COLORS[p.proposed_tier] ?? "bg-sc-border-strong text-sc-text-secondary"}`}>{p.proposed_tier}</span>
                      <span>released: <span className={releaseDateToneClass(p.proposed_release_date)}>{fmtReleaseDate(p.proposed_release_date)}</span></span>
                      <span>· ${p.proposed_input_cost.toFixed(2)} / ${p.proposed_output_cost.toFixed(2)} per 1M · blended ${blendedCost(p.proposed_input_cost, p.proposed_output_cost).toFixed(2)}</span>
                      {isFree && <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-medium tracking-wide">Free</span>}
                      <span>· ctx {fmtTokens(p.proposed_context_window)}</span>
                    </div>
                  )
                })()}
                {(() => {
                  const visibleCaps = p.capabilities.filter((c) => !c.startsWith("_"))
                  return visibleCaps.length > 0 && (
                    <div className="flex flex-wrap gap-1 mt-1">
                      {visibleCaps.map((c) => (
                        <span key={c} className="px-1.5 py-0.5 rounded bg-sc-elevated text-sc-dim text-[10px]">{c}</span>
                      ))}
                    </div>
                  )
                })()}
              </div>
              <div className="flex gap-1.5 shrink-0">
                <button
                  onClick={() => approve.mutate(p.id)}
                  disabled={approve.isPending || isBulkRunning}
                  className="text-[10px] px-2 py-1 rounded bg-green-700/30 text-green-200 hover:bg-green-700/50 disabled:opacity-50"
                >
                  Approve
                </button>
                <button
                  onClick={() => reject.mutate(p.id)}
                  disabled={reject.isPending || isBulkRunning}
                  className="text-[10px] px-2 py-1 rounded bg-sc-border-strong text-sc-text-secondary hover:bg-sc-meta disabled:opacity-50"
                >
                  Reject
                </button>
              </div>
            </div>
          ))}
          {data && data.pending.length === 0 && (
            <div className="text-xs text-sc-dim italic">No pending models</div>
          )}
        </div>
      )}
    </div>
  )
}

// v1.5.4 - sortable usage table. Default sort is cost desc so the
// biggest spend lands at the top (most actionable view). Each
// header has a tiny chevron button - click to sort by that column;
// click again to flip direction.
type UsageSortKey = "name" | "calls" | "input_tokens" | "output_tokens" | "cost_usd"
type UsageSortDir = "asc" | "desc"

function SortChevron({ active, dir }: { active: boolean; dir: UsageSortDir }) {
  return (
    <span className={`inline-block ml-1 text-[8px] leading-none ${active ? "text-sc-text-bright" : "text-sc-meta"}`} aria-hidden>
      {active ? (dir === "asc" ? "▲" : "▼") : "↕"}
    </span>
  )
}

function UsageTable({ models, usageByModel, total }: {
  models: ModelInfo[]
  usageByModel: Record<string, UsageStats>
  total: { calls: number; input_tokens: number; output_tokens: number; cost_usd: number }
}) {
  const [sortKey, setSortKey] = useState<UsageSortKey>("cost_usd")
  const [sortDir, setSortDir] = useState<UsageSortDir>("desc")

  function clickHeader(key: UsageSortKey) {
    if (key === sortKey) {
      setSortDir(sortDir === "asc" ? "desc" : "asc")
      return
    }
    setSortKey(key)
    // Numeric columns default to desc (biggest first); name defaults to asc (A→Z).
    setSortDir(key === "name" ? "asc" : "desc")
  }

  const rows = useMemo(() => {
    const decorated = models.map((m) => {
      const u = usageByModel[m.name]
      return {
        m,
        calls: u?.calls ?? 0,
        input_tokens: u?.input_tokens ?? 0,
        output_tokens: u?.output_tokens ?? 0,
        cost_usd: u?.cost_usd ?? 0,
        hasUsage: !!u,
      }
    })
    decorated.sort((a, b) => {
      let cmp = 0
      if (sortKey === "name") cmp = displayModelName(a.m.name, a.m.provider).localeCompare(displayModelName(b.m.name, b.m.provider))
      else cmp = (a[sortKey] as number) - (b[sortKey] as number)
      return sortDir === "asc" ? cmp : -cmp
    })
    return decorated
  }, [models, usageByModel, sortKey, sortDir])

  const headers: Array<{ key: UsageSortKey; label: string; align: "left" | "right" }> = [
    { key: "name", label: "Model", align: "left" },
    { key: "calls", label: "Calls", align: "right" },
    { key: "input_tokens", label: "Input Tokens", align: "right" },
    { key: "output_tokens", label: "Output Tokens", align: "right" },
    { key: "cost_usd", label: "Cost", align: "right" },
  ]

  return (
    <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
      <h2 className="text-sm font-medium text-sc-muted mb-3">Usage (Last 30 Days)</h2>
      <table className="w-full text-xs">
        <thead>
          <tr className="text-sc-dim">
            {headers.map((h) => (
              <th key={h.key} className={`py-1 ${h.align === "right" ? "text-right" : "text-left"}`}>
                <button
                  type="button"
                  onClick={() => clickHeader(h.key)}
                  title={`Sort by ${h.label}${sortKey === h.key ? ` (${sortDir})` : ""}`}
                  className={`inline-flex items-center px-1 -mx-1 rounded hover:text-sc-text-bright ${sortKey === h.key ? "text-sc-text-bright" : "text-sc-dim"}`}
                >
                  {h.label}
                  <SortChevron active={sortKey === h.key} dir={sortDir} />
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ m, hasUsage, calls, input_tokens, output_tokens, cost_usd }) => (
            <tr key={m.name} className="border-t border-sc-border text-sc-text-secondary">
              <td className="py-1.5">{displayModelName(m.name, m.provider)}</td>
              <td className="text-right py-1.5">{hasUsage ? calls : "-"}</td>
              <td className="text-right py-1.5">{hasUsage ? fmtTokens(input_tokens) : "-"}</td>
              <td className="text-right py-1.5">{hasUsage ? fmtTokens(output_tokens) : "-"}</td>
              <td className="text-right py-1.5">{hasUsage ? `$${cost_usd.toFixed(2)}` : "-"}</td>
            </tr>
          ))}
          <tr className="border-t border-sc-border-strong font-medium text-sc-text-bright">
            <td className="py-1.5">Total</td>
            <td className="text-right py-1.5">{total.calls}</td>
            <td className="text-right py-1.5">{fmtTokens(total.input_tokens)}</td>
            <td className="text-right py-1.5">{fmtTokens(total.output_tokens)}</td>
            <td className="text-right py-1.5">${total.cost_usd.toFixed(2)}</td>
          </tr>
        </tbody>
      </table>
    </div>
  )
}

/** "I've got this task - which model?" Task chips -> top picks with badges,
 *  computed live from the badge engine so new models join automatically. */
interface GuidePick { name: string; badges: string[] }
interface GuideTask { id: string; label: string; blurb: string; picks: GuidePick[] }
function ModelGuide() {
  const [task, setTask] = useState<string>("coding")
  const { data } = useQuery({
    queryKey: ["model-guide"],
    queryFn: () => apiFetch<{ tasks: GuideTask[] }>("/v1/models/guide"),
    staleTime: 5 * 60_000,
  })
  const tasks = data?.tasks ?? []
  const active = tasks.find((t) => t.id === task) ?? tasks[0]
  if (tasks.length === 0) return null
  return (
    <div className="rounded-xl border border-sc-border bg-sc-bg-raised p-4 space-y-3">
      <div className="text-sm font-medium text-white">What should I use? <span className="text-xs text-sc-dim font-normal ml-1">Pick your task, get the right model.</span></div>
      <div className="flex flex-wrap gap-1.5">
        {tasks.map((t) => (
          <button key={t.id} onClick={() => setTask(t.id)}
            className={`text-xs px-3 py-1.5 rounded-full border transition-colors ${active?.id === t.id ? "bg-sc-accent text-white border-sc-accent" : "border-sc-border text-sc-muted hover:text-sc-text hover:border-sc-border-strong"}`}>
            {t.label}
          </button>
        ))}
      </div>
      {active && (
        <div className="grid sm:grid-cols-3 gap-2">
          {active.picks.map((p, i) => (
            <div key={p.name} className={`rounded-lg border p-3 ${i === 0 ? "border-sc-accent/50 bg-sc-accent/5" : "border-sc-border bg-sc-surface"}`}>
              <div className="flex items-center gap-1.5">
                {i === 0 && <span className="text-[9px] px-1.5 py-px rounded-full bg-sc-accent text-white font-semibold uppercase tracking-wide shrink-0">Top pick</span>}
                <span className="text-sm font-medium text-sc-text truncate">{p.name}</span>
              </div>
              <div className="mt-1.5"><ModelBadges model={p.name} max={4} /></div>
            </div>
          ))}
          {active.picks.length === 0 && <div className="text-xs text-sc-dim col-span-3">No enabled model fits this yet.</div>}
        </div>
      )}
      {active && <div className="text-[11px] text-sc-dim">{active.blurb}</div>}
    </div>
  )
}

export default function Models() {
  const qc = useQueryClient()
  const { data, isLoading } = useQuery({
    queryKey: ["models-dashboard"],
    queryFn: () => apiFetch<DashboardResponse>("/v1/models/dashboard"),
  })
  // Media generator counts (image/video/voice) for the modality tab badges.
  const { data: mediaSummary } = useQuery({
    queryKey: ["media-models", "summary"],
    queryFn: () => apiFetch<{ by_modality: Record<string, number> }>("/v1/media-models"),
  })

  const [refreshResult, setRefreshResult] = useState<ProviderRefreshSummary | null>(null)
  // Synchronous multi-provider catalog refresh (decoupled from health). Returns
  // a per-provider summary: new candidates staged, models flagged as removed
  // upstream, and models the provider offers that aren't configured yet.
  const refreshNow = useMutation({
    mutationFn: () => apiFetch<ProviderRefreshSummary>("/v1/models/refresh-providers", { method: "POST" }),
    onSuccess: (summary) => {
      setRefreshResult(summary)
      qc.invalidateQueries({ queryKey: ["models-dashboard"] })
      qc.invalidateQueries({ queryKey: ["models-pending"] })
    },
  })
  // Bulk-disable the models a refresh flagged as removed upstream.
  const disableFlagged = useMutation({
    mutationFn: async (names: string[]) => {
      for (const n of names) {
        await apiFetch(`/v1/models/${encodeURIComponent(n)}`, {
          method: "PATCH", body: JSON.stringify({ enabled: false }),
        }).catch(() => { /* skip individual failures */ })
      }
    },
    onSuccess: (_d, names) => {
      setRefreshResult((r) => r && {
        ...r,
        providers: r.providers.map((p) => ({ ...p, flagged_dead: p.flagged_dead.filter((n) => !names.includes(n)) })),
      })
      qc.invalidateQueries({ queryKey: ["models-dashboard"] })
    },
  })

  const [batchSummary, setBatchSummary] = useState<HealthCheckBatchResponse["summary"] | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const deferredQuery = useDeferredValue(searchQuery)
  // Modality tab (text/chat by default; image/video/voice surface media models)
  // and a single toggle that hides all the admin/diagnostic tooling so the page
  // is minimal by default.
  const [modality, setModality] = useState<Modality>("all")
  const [showAdvanced, setShowAdvanced] = useState(false)
  // Models past the 1.5-year cutoff are hidden unless the user opts in.
  const [showOldModels, setShowOldModels] = useState(false)

  // Page-level "Test all" walker. Replaces the previous bulk endpoint
  // call so the user sees per-row spinner activation as the walk
  // descends the visible list. Replaces the previous bulk endpoint
  // call so the user sees per-row spinner activation as the walk
  // descends the visible list. Sequential by design - top-to-bottom
  // visual progress beats parallel speed for a button the user is
  // staring at.
  const [bulkTesting, setBulkTesting] = useState<{
    scope: "enabled" | "failed"
    names: string[]
    currentIndex: number
    currentName: string | null
    workingCount: number
    failedCount: number
  } | null>(null)

  async function runSequentialBulk(scope: "enabled" | "failed", names: string[]) {
    if (names.length === 0) {
      setBatchSummary({ working: 0, failed: 0 })
      return
    }
    setBatchSummary(null)
    setBulkTesting({ scope, names, currentIndex: 0, currentName: names[0], workingCount: 0, failedCount: 0 })
    let working = 0
    let failed = 0
    for (let i = 0; i < names.length; i++) {
      setBulkTesting((prev) => prev && { ...prev, currentIndex: i, currentName: names[i] })
      try {
        const res = await apiFetch<HealthCheckSingleResult>(
          `/v1/models/${encodeURIComponent(names[i])}/health-check`,
          { method: "POST" },
        )
        if (res.status === "working") working++
        else failed++
      } catch {
        failed++
      }
      setBulkTesting((prev) => prev && { ...prev, workingCount: working, failedCount: failed })
      // Refresh the dashboard query each step so badges + sort settle
      // as the walk progresses (rather than all at the end).
      qc.invalidateQueries({ queryKey: ["models-dashboard"] })
    }
    setBatchSummary({ working, failed })
    setBulkTesting(null)
    qc.invalidateQueries({ queryKey: ["models"] })
    qc.invalidateQueries({ queryKey: ["models-for-draw-generate"] })
    qc.invalidateQueries({ queryKey: ["models-for-schedule-generate"] })
    qc.invalidateQueries({ queryKey: ["models-for-workflow-generate"] })
  }

  if (isLoading || !data) return <div className="p-8 text-sc-dim animate-pulse">Loading models...</div>

  const totalUsage = Object.values(data.usage_by_model).reduce(
    (acc, u) => ({ calls: acc.calls + u.calls, input_tokens: acc.input_tokens + u.input_tokens, output_tokens: acc.output_tokens + u.output_tokens, cost_usd: acc.cost_usd + u.cost_usd }),
    { calls: 0, input_tokens: 0, output_tokens: 0, cost_usd: 0 }
  )

  // Filter:
  //   * alias rows (`name !== litellm_model`) - they duplicate a
  //     versioned leaf and crowd the page with "claude-opus" next
  //     to "claude-opus-4-7". The aliases still exist server-side
  //     for routing; we simply hide them from the visual list.
  //   * disabled rows route to their own /models/disabled page; only
  //     enabled rows render in the main provider grid.
  const visibleModels = data.models.filter((m) => !m.is_alias)
  // Filter on the DEFERRED query, not the live one: the input updates
  // instantly (searchQuery) while the expensive 340-row filter +
  // bucketing + card render below runs against deferredQuery at lower
  // priority, so keystrokes never block on the list re-render.
  const q = deferredQuery.trim().toLowerCase()
  const matchesSearch = (m: ModelInfo) =>
    !q
    || m.name.toLowerCase().includes(q)
    || (m.litellm_model || "").toLowerCase().includes(q)
    || (m.provider || "").toLowerCase().includes(q)
  // Age gate: rows past the 1.5-year cutoff drop out of the grid (and
  // the tab counts) unless "show older" is on, so every count matches
  // what's actually rendered. The count of hidden-by-age rows feeds
  // the toggle chip under the grid.
  const passesAgeGate = (m: ModelInfo) => showOldModels || !isOlderThanCutoff(m.release_date)
  const enabledModels = visibleModels.filter((m) => m.enabled && matchesSearch(m) && passesAgeGate(m))
  const enabledTotalCount = visibleModels.filter((m) => m.enabled && passesAgeGate(m)).length
  const oldEnabledCount = visibleModels.filter((m) => m.enabled && isOlderThanCutoff(m.release_date)).length
  const disabledCount = visibleModels.filter((m) => !m.enabled).length

  // Modality tabs. Media counts include disabled models (they're mostly off by
  // default and the point is to discover them). The text/all provider grid
  // still shows enabled-only; media tabs render their own MediaModelsView.
  const isMediaModality = MEDIA_MODALITIES.includes(modality)
  // Media counts come from the media_models registry (the real generators),
  // NOT the LLM capability tags - those describe input modality, not a media
  // generator, which is exactly the bug this fixes.
  const mediaBy = mediaSummary?.by_modality ?? {}
  const modalityCounts: Record<Modality, number> = {
    all: enabledTotalCount,
    text: visibleModels.filter((m) => m.enabled && modelHasModality(m, "text") && passesAgeGate(m)).length,
    image: mediaBy.image ?? 0,
    video: mediaBy.video ?? 0,
    voice: mediaBy.voice ?? 0,
  }
  // The enabled models feeding the provider sections, narrowed to the active
  // (non-media) modality.
  const sectionModels = modality === "text" ? enabledModels.filter((m) => modelHasModality(m, "text")) : enabledModels

  // Build the set of names a direct-API enabled row already covers.
  // Each manually-seeded OpenRouter mirror (or-claude-opus,
  // or-gpt-5, or-gemini-pro, etc.) maps cleanly to a direct row by
  // stripping the "or-" prefix; if that direct row exists AND is
  // enabled we hide the OR mirror to honor the "no duplicates"
  // rule. OR rows without a direct equivalent (or-free-*, or-glm-*,
  // or-kimi-*, or-qwen-*, frontier-only OR specials) keep showing.
  const directApiNames = new Set<string>()
  for (const m of sectionModels) {
    if ((DIRECT_API_PROVIDERS as readonly string[]).includes(m.provider)) {
      directApiNames.add(m.name)
      // Also index by family root so or-claude-opus matches both
      // claude-opus (alias) AND any claude-opus-* leaf.
      const parts = m.name.split("-")
      for (let i = 2; i <= parts.length; i++) directApiNames.add(parts.slice(0, i).join("-"))
    }
  }
  function isDuplicateOpenRouterMirror(m: ModelInfo): boolean {
    if (m.provider !== "openrouter") return false
    if (!m.name.startsWith("or-")) return false
    const stripped = m.name.replace(/^or-/, "")
    return directApiNames.has(stripped)
  }

  const directApi: Record<string, ModelInfo[]> = {}
  const openrouter: ModelInfo[] = []
  const local: ModelInfo[] = []
  const other: ModelInfo[] = []

  for (const m of sectionModels) {
    const p = m.provider
    if (p === "openrouter") {
      if (isDuplicateOpenRouterMirror(m)) continue
      openrouter.push(m)
    }
    else if (p === "lm_studio") local.push(m)
    else if ((DIRECT_API_PROVIDERS as readonly string[]).includes(p)) {
      if (!directApi[p]) directApi[p] = []
      directApi[p].push(m)
    } else other.push(m)
  }

  // Favorites float to the top because the backend returns rows
  // favorited-first and the bucketing above preserves that order.
  // Deliberately NOT re-sorted client-side: the star-toggle cache
  // patch keeps array order, so a just-starred card stays under the
  // user's finger instead of teleporting to the top of its section
  // (which read as "the model disappeared"). Favorites-first order
  // catches up on the next page load.
  const openrouterSorted = openrouter
  const localSorted = local
  const otherSorted = other

  const spendFor = (rows: ModelInfo[]): number =>
    rows.reduce((sum, r) => sum + (data.usage_by_model[r.name]?.cost_usd ?? 0), 0)

  const lastRefresh = data.last_catalog_refresh

  // Most-recent price change per model - the API returns the
  // newest 30 across all models in DESC order, so the first hit
  // for a given name is the newest one.
  const priceChangesByName: Record<string, PriceChange> = {}
  for (const c of data.recent_price_changes ?? []) {
    if (!priceChangesByName[c.model_name]) priceChangesByName[c.model_name] = c
  }

  return (
    <div className="max-w-6xl space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-white">Models</h1>
        <div className="flex items-center gap-3 text-xs">
          {/* Only surface the gateway status when there's a problem - the
              "Healthy" line was just noise. */}
          {data.litellm_health !== "ok" && (
            <div className="flex items-center gap-2">
              <span className="inline-block w-2.5 h-2.5 rounded-full bg-red-500" />
              <span className="text-sc-muted">LiteLLM Gateway Unreachable</span>
            </div>
          )}
        </div>
      </div>

      {/* "I've got this task - which model?" - non-expert task guide. */}
      <ModelGuide />

      {/* Search bar - filters all sections by name / provider /
          litellm slug (case-insensitive substring). Empty input shows
          everything. */}
      <div className="relative">
        <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-sc-dim pointer-events-none" />
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder="Search models by name, provider, or litellm slug…"
          className="w-full pl-9 pr-9 py-2 text-sm rounded-lg bg-sc-surface border border-sc-border text-sc-text-strong placeholder:text-sc-dim focus:outline-none focus:border-sc-meta"
        />
        {searchQuery && (
          <button
            onClick={() => setSearchQuery("")}
            title="Clear search"
            className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded hover:bg-sc-elevated text-sc-dim hover:text-sc-text-bright"
          >
            <X size={14} />
          </button>
        )}
        {q && (
          <div className="absolute right-10 top-1/2 -translate-y-1/2 text-[11px] text-sc-dim pointer-events-none">
            {enabledModels.length} of {enabledTotalCount}
          </div>
        )}
      </div>

      {/* Modality tabs - Text/chat by default; Image / Video / Voice surface the
          media models (mostly disabled) so they can be seen and enabled. */}
      <div className="flex items-center gap-1.5 flex-wrap">
        {(["all", "text", "image", "video", "voice"] as Modality[]).map((mod) => {
          const meta = MODALITY_META[mod]
          const active = modality === mod
          return (
            <button key={mod} onClick={() => setModality(mod)}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm border transition-colors ${active ? "border-sc-accent bg-sc-accent/15 text-sc-accent" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}>
              <meta.icon size={14} /> {meta.label}
              <span className={`text-[10px] ${active ? "text-sc-accent/80" : "text-sc-dim"}`}>{modalityCounts[mod]}</span>
            </button>
          )
        })}
        <button onClick={() => setShowAdvanced((v) => !v)}
          title="Show catalog refresh, connection health, usage, routing, and internal-system tools"
          className={`ml-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm border transition-colors ${showAdvanced ? "border-sc-accent bg-sc-accent/15 text-sc-accent" : "border-sc-border text-sc-muted hover:bg-sc-hover"}`}>
          <SlidersHorizontal size={14} /> Advanced tools {showAdvanced ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
      </div>

      {/* Everything below the tabs is either the media view or the standard
          provider grid; the admin/diagnostic tooling is gated behind
          "Advanced tools" so the page is minimal by default. */}
      {showAdvanced && (<>
      {/* Catalog refresher status + manual trigger */}
      <div className="flex items-center justify-between gap-3 p-3 rounded-lg border border-sc-border bg-sc-surface/50">
        <div className="text-xs text-sc-muted">
          {lastRefresh ? (
            <>
              <span className="text-sc-text-bright font-medium">OpenRouter catalog</span> last refreshed {formatDateTime(lastRefresh.fetched_at)}
              {" · "}
              <span className="text-sc-dim">
                {lastRefresh.model_count} upstream / staged {lastRefresh.staged_count} / skipped {lastRefresh.skipped_count}
                {lastRefresh.price_updates > 0 && (
                  <span className="text-emerald-300"> · synced {lastRefresh.price_updates} price change{lastRefresh.price_updates === 1 ? "" : "s"}</span>
                )}
              </span>
            </>
          ) : (
            <span>OpenRouter catalog refresher hasn't run yet - first run lands within 5 minutes of API startup.</span>
          )}
          <div className="text-[10px] text-sc-dim mt-0.5">Twice-weekly cadence · also syncs prices from openrouter.ai for any direct-API row that has changed.</div>
        </div>
        <button
          onClick={() => refreshNow.mutate()}
          disabled={refreshNow.isPending}
          title="Re-fetch the catalog from the model providers: discover new models, sync prices, and flag any that no longer exist. Does NOT test connection health - use the Connection health buttons below for that."
          className="text-xs px-3 py-1.5 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-bright hover:bg-sc-border-strong disabled:opacity-50 inline-flex items-center gap-1.5"
        >
          {refreshNow.isPending
            ? <><Loader2 size={11} className="animate-spin" /> Refreshing…</>
            : "Refresh from providers"}
        </button>
      </div>

      {/* Provider refresh result - per-provider summary from the last
          "Refresh from providers" run. Catalog-only; never touches health. */}
      {refreshResult && (
        <div className="p-3 rounded-lg border border-sc-border bg-sc-surface/50 space-y-2">
          <div className="flex items-center justify-between">
            <div className="text-xs text-sc-text-secondary font-medium">
              Provider refresh - <span className="text-emerald-300">{refreshResult.total_staged} new staged</span> · <span className="text-red-300">{refreshResult.total_flagged} flagged as removed upstream</span>
            </div>
            <button onClick={() => setRefreshResult(null)} title="Dismiss" className="text-sc-dim hover:text-sc-text-bright">
              <X size={14} />
            </button>
          </div>
          {refreshResult.providers.map((p) => (
            <div key={p.provider} className="text-[11px] border-t border-sc-border pt-1.5">
              <div className="flex items-center gap-2 flex-wrap">
                <BrandLogo provider={p.provider} size={14} />
                <span className="text-sc-text-bright font-medium">{PROVIDER_LABELS[p.provider] ?? p.provider}</span>
                {p.ok ? (
                  <span className="text-sc-dim">
                    {p.live_count} live · {p.configured_count} configured
                    {p.staged > 0 && <> · <span className="text-emerald-300">{p.staged} new staged</span></>}
                    {p.flagged_dead.length > 0 && <> · <span className="text-red-300">{p.flagged_dead.length} flagged</span></>}
                  </span>
                ) : (
                  <span className="text-amber-400">skipped - {p.skip_reason}</span>
                )}
              </div>
              {p.flagged_dead.length > 0 && (
                <div className="mt-1 flex items-start gap-2">
                  <div className="text-red-300/85 flex-1 break-words">No longer offered upstream: {p.flagged_dead.join(", ")}</div>
                  <button
                    onClick={() => disableFlagged.mutate(p.flagged_dead)}
                    disabled={disableFlagged.isPending}
                    className="shrink-0 text-[10px] px-2 py-0.5 rounded border border-red-700/50 bg-red-900/30 text-red-200 hover:bg-red-900/50 disabled:opacity-50"
                  >
                    Disable {p.flagged_dead.length}
                  </button>
                </div>
              )}
              {p.new_available.length > 0 && (
                <div className="mt-1 text-sc-dim">
                  Available, not configured: <span className="text-sc-muted">{p.new_available.slice(0, 12).join(", ")}{p.new_available.length > 12 ? ` +${p.new_available.length - 12} more` : ""}</span>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Health check toolbar - single user-triggered action so we
          never blast every provider on page load. Concurrency cap of
          4 lives in the API. Untested rows show a gray "Not tested"
          badge until run. Failed rows are auto-hidden from execution
          pickers (Chat / Agents / Wizard / Workflows). */}
      <div className="flex items-center justify-between gap-3 p-3 rounded-lg border border-sc-border bg-sc-surface/50">
        <div className="text-xs text-sc-muted">
          <span className="text-sc-text-bright font-medium">Connection health</span>
          <span className="text-sc-dim"> - sends a minimal "hi" to each enabled model and records pass/fail.</span>
          {batchSummary && (
            <div className="text-[11px] mt-0.5">
              <span className="text-emerald-300">{batchSummary.working} working</span>
              <span className="text-sc-dim"> · </span>
              <span className="text-red-300">{batchSummary.failed} failed</span>
            </div>
          )}
        </div>
        <div className="flex items-center gap-2">
          <CopyAllErrorsButton models={enabledModels} />
          <button
            onClick={() => {
              const names: string[] = []
              for (const p of DIRECT_API_PROVIDERS) {
                const rows = directApi[p]
                if (!rows) continue
                for (const m of rows) names.push(m.name)
              }
              for (const m of openrouterSorted) names.push(m.name)
              for (const m of localSorted) names.push(m.name)
              for (const m of otherSorted) names.push(m.name)
              runSequentialBulk("enabled", names)
            }}
            disabled={bulkTesting !== null}
            title="Walk every enabled model in visible order, sending a minimal 'hi' to each. Each row's spinner activates as the walk reaches it."
            className="text-xs px-3 py-1.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-100 hover:bg-amber-500/25 disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            {bulkTesting?.scope === "enabled"
              ? <><Loader2 size={11} className="animate-spin" /> Testing {bulkTesting.currentIndex + 1}/{bulkTesting.names.length}</>
              : <><Zap size={11} /> Test all enabled</>}
          </button>
          <button
            onClick={() => {
              const names: string[] = []
              const collect = (m: ModelInfo) => { if (m.health_status === "failed") names.push(m.name) }
              for (const p of DIRECT_API_PROVIDERS) {
                const rows = directApi[p]
                if (!rows) continue
                for (const m of rows) collect(m)
              }
              for (const m of openrouterSorted) collect(m)
              for (const m of localSorted) collect(m)
              for (const m of otherSorted) collect(m)
              runSequentialBulk("failed", names)
            }}
            disabled={bulkTesting !== null}
            title="Re-run health checks against models that previously failed, in visible order."
            className="text-xs px-3 py-1.5 rounded bg-sc-elevated border border-sc-border-strong text-sc-text-bright hover:bg-sc-border-strong disabled:opacity-50 inline-flex items-center gap-1.5"
          >
            {bulkTesting?.scope === "failed"
              ? <><Loader2 size={11} className="animate-spin" /> Retesting {bulkTesting.currentIndex + 1}/{bulkTesting.names.length}</>
              : "Retest failed"}
          </button>
        </div>
      </div>

      {/* Pending OpenRouter candidates */}
      <PendingPanel
        pendingCount={data.pending_count}
        onChange={() => qc.invalidateQueries({ queryKey: ["models-dashboard"] })}
      />
      </>)}

      {/* Media modality view (Image / Video / Voice) - replaces the provider
          grid so the user can see and enable those models directly. */}
      {isMediaModality && <MediaModelsView modality={modality} />}

      {/* Standard provider grid (All / Text). */}
      {!isMediaModality && (<>
      {/* Direct API providers */}
      {DIRECT_API_PROVIDERS.map((p) => {
        const rows = directApi[p]
        if (!rows || rows.length === 0) return null
        return (
          <ProviderSection
            key={p}
            label={`Direct API · ${PROVIDER_LABELS[p]}`}
            providerKey={p}
            models={rows}
            usageByModel={data.usage_by_model}
            assistantsByModel={data.assistants_by_model}
            priceChangesByName={priceChangesByName}
            totalSpend={spendFor(rows)}
            bulkActiveName={bulkTesting?.currentName ?? null}
          />
        )
      })}

      {/* OpenRouter */}
      <ProviderSection
        label={PROVIDER_LABELS.openrouter}
        providerKey="openrouter"
        models={openrouterSorted}
        usageByModel={data.usage_by_model}
        assistantsByModel={data.assistants_by_model}
        priceChangesByName={priceChangesByName}
        totalSpend={spendFor(openrouterSorted)}
        bulkActiveName={bulkTesting?.currentName ?? null}
      />

      {/* Local LLMs */}
      <ProviderSection
        label={PROVIDER_LABELS.lm_studio}
        providerKey="lm_studio"
        models={localSorted}
        usageByModel={data.usage_by_model}
        assistantsByModel={data.assistants_by_model}
        priceChangesByName={priceChangesByName}
        totalSpend={spendFor(localSorted)}
        bulkActiveName={bulkTesting?.currentName ?? null}
      />

      {otherSorted.length > 0 && (
        <ProviderSection
          label="Other"
          providerKey={null}
          models={otherSorted}
          usageByModel={data.usage_by_model}
          assistantsByModel={data.assistants_by_model}
          priceChangesByName={priceChangesByName}
          totalSpend={spendFor(otherSorted)}
          bulkActiveName={bulkTesting?.currentName ?? null}
        />
      )}

      {/* Age-gate chip - keeps the hidden-by-age rows reachable and
          makes the cutoff visible instead of silent. */}
      {oldEnabledCount > 0 && (
        <button
          onClick={() => setShowOldModels((v) => !v)}
          className="w-full py-2 rounded-lg border border-dashed border-sc-border text-xs text-sc-dim hover:text-sc-text hover:bg-sc-hover transition-colors"
          title={`Models released more than ${OLD_MODEL_CUTOFF_MONTHS} months ago are hidden from this list by default.`}
        >
          {showOldModels
            ? `Hide the ${oldEnabledCount} model${oldEnabledCount === 1 ? "" : "s"} older than 1.5 years`
            : `${oldEnabledCount} model${oldEnabledCount === 1 ? "" : "s"} older than 1.5 years hidden - show anyway`}
        </button>
      )}
      </>)}

      {/* Disabled models live on a dedicated page - the list is
          long enough that an inline panel would dominate this page. */}
      <Link
        to="/models/disabled"
        className="flex items-center justify-between gap-3 px-4 py-3 rounded-lg border border-sc-border bg-sc-surface/40 hover:bg-sc-surface/70 hover:border-sc-border-strong transition-colors"
      >
        <div>
          <div className="text-sm font-medium text-sc-text-bright">Disabled models</div>
          <div className="text-[11px] text-sc-dim mt-0.5">
            {disabledCount === 0
              ? "Nothing disabled yet - open to review later."
              : `${disabledCount} disabled · re-enable requires explicit approval.`}
          </div>
        </div>
        <span className="text-xs text-sc-muted">View →</span>
      </Link>

      {showAdvanced && (<>
      {/* System usage map */}
      <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
        <h2 className="text-sm font-medium text-sc-muted mb-3">Internal System → Model Mapping</h2>
        <div className="space-y-1.5">
          {data.system_usage.map((s) => (
            <div key={s.system} className="flex items-center justify-between text-xs">
              <span className="text-sc-text-secondary">{s.system}</span>
              <div className="flex items-center gap-2">
                <span className="text-sc-muted font-mono">{s.model}</span>
                <span className={`text-[10px] px-1.5 py-0.5 rounded ${TIER_COLORS[s.tier] ?? "bg-sc-border-strong text-sc-text-secondary"}`}>{s.tier}</span>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Usage stats table - sortable columns, default cost desc */}
      <UsageTable models={data.models} usageByModel={data.usage_by_model} total={totalUsage} />

      {/* Routing rules */}
      {Object.keys(data.routing_rules_by_model).length > 0 && (
        <div className="p-4 rounded-lg border border-sc-border bg-sc-surface">
          <h2 className="text-sm font-medium text-sc-muted mb-3">Routing Rules by Model</h2>
          {Object.entries(data.routing_rules_by_model).map(([model, rules]) => (
            <div key={model} className="mb-3 last:mb-0">
              <h3 className="text-xs font-medium text-sc-text-secondary mb-1">{model}</h3>
              {rules.map((r) => (
                <div key={r.id} className="flex items-center justify-between text-[10px] text-sc-dim py-0.5">
                  <span>p{r.priority} - {r.name}</span>
                  <span className={`px-1.5 py-0.5 rounded ${r.enabled ? "bg-green-500/20 text-green-400" : "bg-sc-border-strong text-sc-muted"}`}>
                    {r.enabled ? "ON" : "OFF"}
                  </span>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
      </>)}
    </div>
  )
}
