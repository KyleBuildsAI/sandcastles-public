import { useState } from "react"
import { createPortal } from "react-dom"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  CheckCircle, Circle, ChevronDown, ChevronRight, Eye, EyeOff, Power,
  Plus, X, Webhook, KeyRound, Trash2, Send, Loader2,
} from "../components/lucide"

interface Integration {
  id?: string
  service: string; display_name: string; status: string
  details: Record<string, string>
  tools: Array<{ name: string; enabled: boolean }>
  builtin?: boolean
  kind?: string
}

function StatusIcon({ status }: { status: string }) {
  if (status === "connected") return <CheckCircle size={18} className="text-green-500" />
  return <Circle size={18} className="text-sc-meta" />
}

function isSensitive(key: string): boolean {
  return /email|address|password|token|key|secret|endpoint/i.test(key)
}

const calendarSetup = [
  "Go to Google Cloud Console → Create a project",
  "Enable the Google Calendar API",
  "Create a service account and download the JSON key",
  "Place the key at config/google/service-account.json",
  "Share your calendar with the service account email",
  "Restart the API server",
]
const gmailSetup = [
  "Enable 2-Step Verification on your Google account",
  "Go to myaccount.google.com/apppasswords",
  "Generate an app password for 'SandCastles'",
  "Add GMAIL_ADDRESS and GMAIL_APP_PASSWORD to .env",
  "Restart the API server",
]

const WEBHOOK_SERVICES = [
  { value: "slack", label: "Slack (incoming webhook)" },
  { value: "discord", label: "Discord (webhook)" },
  { value: "custom", label: "Custom endpoint" },
]

// ── Add-integration form (portaled to body) ──────────────────────────────────
function AddIntegrationModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [kind, setKind] = useState<"webhook" | "api_key">("webhook")
  const [service, setService] = useState("slack")
  const [label, setLabel] = useState("")
  const [url, setUrl] = useState("")
  const [value, setValue] = useState("")
  const [baseUrl, setBaseUrl] = useState("")
  const [error, setError] = useState<string | null>(null)

  const mut = useMutation({
    mutationFn: () => apiFetch("/v1/integrations", {
      method: "POST",
      body: JSON.stringify(
        kind === "webhook"
          ? { kind, service, label: label.trim(), url: url.trim() }
          : { kind, service: service.trim() || "custom", label: label.trim(), value: value.trim(), base_url: baseUrl.trim() || undefined },
      ),
    }),
    onSuccess: onCreated,
    onError: (e: Error) => setError(e.message),
  })

  const canSubmit = label.trim() && (kind === "webhook" ? url.trim() : value.trim())

  return createPortal(
    <div className="fixed inset-0 z-[100] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-sc-surface border border-sc-border-strong rounded-xl w-full max-w-md" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between px-5 py-3 border-b border-sc-border">
          <h2 className="text-base font-semibold text-white">Add an integration</h2>
          <button onClick={onClose} className="text-sc-dim hover:text-white"><X size={16} /></button>
        </div>
        <div className="p-5 space-y-4 text-sm">
          {/* Type */}
          <div className="grid grid-cols-2 gap-2">
            {([["webhook", "Webhook", Webhook], ["api_key", "API key", KeyRound]] as const).map(([k, lbl, Icon]) => (
              <button
                key={k}
                onClick={() => { setKind(k); setService(k === "webhook" ? "slack" : "custom"); setError(null) }}
                className={`flex items-center justify-center gap-2 px-3 py-2 rounded-lg border text-xs transition-colors ${kind === k ? "border-sc-accent bg-sc-accent/10 text-white" : "border-sc-border bg-sc-elevated text-sc-muted hover:text-white"}`}
              >
                <Icon size={14} /> {lbl}
              </button>
            ))}
          </div>

          {kind === "webhook" ? (
            <>
              <Field label="Service">
                <select value={service} onChange={(e) => setService(e.target.value)} className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright">
                  {WEBHOOK_SERVICES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                </select>
              </Field>
              <Field label="Name"><input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Team alerts" className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright" /></Field>
              <Field label="Webhook URL"><input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://hooks.slack.com/services/…" className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright font-mono text-xs" /></Field>
              <p className="text-[11px] text-sc-meta">Your critical + warning alerts get posted here. Slack &amp; Discord accept these directly; a custom endpoint receives the raw JSON.</p>
            </>
          ) : (
            <>
              <Field label="Service"><input value={service === "slack" ? "" : service} onChange={(e) => setService(e.target.value)} placeholder="github, openweather, …" className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright" /></Field>
              <Field label="Name"><input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="GitHub token" className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright" /></Field>
              <Field label="Key / token"><input type="password" value={value} onChange={(e) => setValue(e.target.value)} placeholder="•••••••••••••" className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright font-mono text-xs" /></Field>
              <Field label="Base URL (optional)"><input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.github.com" className="w-full bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sc-text-bright font-mono text-xs" /></Field>
              <p className="text-[11px] text-sc-meta">Stored securely for tools and workflows that call this service.</p>
            </>
          )}

          {error && <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded p-2">{error}</div>}
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={onClose} className="text-xs px-3 py-1.5 rounded-lg bg-sc-elevated text-sc-text-bright">Cancel</button>
            <button onClick={() => mut.mutate()} disabled={!canSubmit || mut.isPending} className="text-xs px-3 py-1.5 rounded-lg bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50 inline-flex items-center gap-1.5">
              {mut.isPending ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />} Add integration
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <div><label className="text-[10px] uppercase tracking-wide text-sc-dim block mb-1">{label}</label>{children}</div>
}

// ── A user-added integration card (webhook / api_key) ────────────────────────
function CustomCard({ intg, onChanged }: { intg: Integration; onChanged: () => void }) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const test = useMutation({
    mutationFn: () => apiFetch<{ ok: boolean }>(`/v1/integrations/${intg.id}/test`, { method: "POST" }),
    onSuccess: () => setMsg({ ok: true, text: "Test message delivered." }),
    onError: (e: Error) => setMsg({ ok: false, text: e.message }),
  })
  const remove = useMutation({
    mutationFn: () => apiFetch(`/v1/integrations/${intg.id}`, { method: "DELETE" }),
    onSuccess: onChanged,
  })
  const Icon = intg.kind === "webhook" ? Webhook : KeyRound
  return (
    <div className="p-5 rounded-lg border border-sc-border bg-sc-surface">
      <div className="flex items-center gap-3 mb-2">
        <Icon size={18} className="text-sc-accent" />
        <span className="text-lg font-semibold text-white">{intg.display_name}</span>
        <span className="px-2 py-0.5 rounded text-xs bg-green-500/20 text-green-400">Connected</span>
        <span className="text-[10px] text-sc-meta uppercase tracking-wide">{intg.service} · {intg.kind}</span>
        <div className="ml-auto flex items-center gap-1.5">
          {intg.kind === "webhook" && (
            <button onClick={() => { setMsg(null); test.mutate() }} disabled={test.isPending} className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded bg-sc-elevated hover:bg-sc-border-strong text-sc-text-secondary disabled:opacity-50">
              {test.isPending ? <Loader2 size={11} className="animate-spin" /> : <Send size={11} />} Test
            </button>
          )}
          <button onClick={() => { if (confirm(`Remove "${intg.display_name}"?`)) remove.mutate() }} className="p-1.5 rounded text-sc-meta hover:text-red-400 hover:bg-red-500/10" title="Remove">
            <Trash2 size={14} />
          </button>
        </div>
      </div>
      <div className="text-sm text-sc-muted space-y-1">
        {Object.entries(intg.details).map(([k, v]) => (
          <div key={k} className="flex items-center gap-2"><span className="text-sc-dim">{k}:</span><span className={isSensitive(k) ? "text-sc-meta font-mono text-xs" : ""}>{v}</span></div>
        ))}
      </div>
      {msg && <div className={`mt-2 text-xs rounded p-2 border ${msg.ok ? "text-green-300 bg-green-500/10 border-green-500/30" : "text-red-300 bg-red-500/10 border-red-500/30"}`}>{msg.text}</div>}
    </div>
  )
}

export default function Integrations() {
  const qc = useQueryClient()
  const { data } = useQuery({ queryKey: ["integrations"], queryFn: () => apiFetch<{ integrations: Integration[] }>("/v1/integrations") })
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [showSensitive, setShowSensitive] = useState<Record<string, boolean>>({})
  const [addOpen, setAddOpen] = useState(false)

  const toggleExpand = (key: string) => setExpanded((p) => ({ ...p, [key]: !p[key] }))
  const toggleSensitive = (key: string) => setShowSensitive((p) => ({ ...p, [key]: !p[key] }))
  const refresh = () => qc.invalidateQueries({ queryKey: ["integrations"] })

  const toolToggle = useMutation({
    mutationFn: (t: { name: string; enabled: boolean }) => apiFetch(`/v1/tools/${t.name}/${t.enabled ? "disable" : "enable"}`, { method: "POST" }),
    onSuccess: refresh,
  })

  const integrations = data?.integrations ?? []

  return (
    <div className="max-w-3xl space-y-6">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-white">Integrations</h1>
          <p className="text-sm text-sc-dim mt-0.5">Connect external services — webhooks and API keys — so SandCastles can act on them.</p>
        </div>
        <button onClick={() => setAddOpen(true)} className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sc-accent text-white text-sm hover:bg-sc-accent-hover">
          <Plus size={14} /> Add integration
        </button>
      </div>

      {integrations.map((intg) => {
        if (intg.builtin === false) return <CustomCard key={intg.id} intg={intg} onChanged={refresh} />

        const isCalendar = intg.service === "google_calendar"
        const steps = isCalendar ? calendarSetup : gmailSetup
        const showSetup = expanded[intg.service]
        return (
          <div key={intg.service} className="p-5 rounded-lg border border-sc-border bg-sc-surface">
            <div className="flex items-center gap-3 mb-3">
              <StatusIcon status={intg.status} />
              <span className="text-lg font-semibold text-white">{intg.display_name}</span>
              <span className={`px-2 py-0.5 rounded text-xs ${intg.status === "connected" ? "bg-green-500/20 text-green-400" : "bg-sc-border-strong text-sc-muted"}`}>
                {intg.status === "connected" ? "Connected" : "Not Configured"}
              </span>
            </div>

            {intg.status === "connected" && (
              <div className="text-sm text-sc-muted mb-3 space-y-1">
                {Object.entries(intg.details).filter(([k]) => k !== "reason").map(([k, v]) => {
                  const sensitive = isSensitive(k)
                  const revealed = showSensitive[`${intg.service}-${k}`]
                  const displayVal = sensitive && !revealed ? "••••••••" : v
                  return (
                    <div key={k} className="flex items-center gap-2">
                      <span className="text-sc-dim">{k}:</span>
                      <span className={sensitive && !revealed ? "text-sc-meta" : ""}>{displayVal}</span>
                      {sensitive && (
                        <button onClick={() => toggleSensitive(`${intg.service}-${k}`)} className="text-sc-meta hover:text-sc-muted" title={revealed ? "Hide" : "Show"}>
                          {revealed ? <EyeOff size={12} /> : <Eye size={12} />}
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            )}

            {intg.status !== "connected" && (
              <div className="mb-3">
                <button onClick={() => toggleExpand(intg.service)} className="flex items-center gap-1 text-sm text-sc-accent hover:text-sc-accent-hover">
                  {showSetup ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  Setup Instructions
                </button>
                {showSetup && <ol className="mt-2 ml-4 space-y-1 text-sm text-sc-muted list-decimal">{steps.map((s, i) => <li key={i}>{s}</li>)}</ol>}
              </div>
            )}

            <div className="flex gap-2 flex-wrap">
              {intg.tools.map((t) => (
                <button key={t.name} onClick={() => toolToggle.mutate(t)} className={`flex items-center gap-1.5 px-2 py-1 rounded text-xs transition-colors ${t.enabled ? "bg-sc-elevated text-sc-text-secondary hover:bg-sc-border-strong" : "bg-sc-elevated/50 text-sc-meta hover:text-sc-muted"}`}>
                  <Power size={10} className={t.enabled ? "text-green-400" : "text-sc-meta"} />
                  {t.name}
                </button>
              ))}
            </div>
          </div>
        )
      })}

      {addOpen && <AddIntegrationModal onClose={() => setAddOpen(false)} onCreated={() => { setAddOpen(false); refresh() }} />}
    </div>
  )
}
