import { useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { MessageSquare, Check, Loader2, ChevronDown, AlertTriangle, Clock, Stethoscope, RefreshCw } from "../components/lucide"
import Switch from "../components/ui/Switch"
import BrandLogo from "../components/channels/BrandLogo"

type RuntimeState = "connected" | "connecting" | "stopped" | "failed"
interface LogError { at: string; message: string; level: string }
interface Channel {
  id: string; name: string; tagline: string; implemented: boolean
  envVars: string[]; optionalEnvVars?: string[]
  requirements: string[]; steps: string[]; note?: string
  status: "connected" | "needs_setup" | "planned"
  enabled: boolean; env_present: string[]; env_missing: string[]
  runtime: RuntimeState | null; runtime_detail: string; runtime_since: string | null
  error_count_24h: number; last_error: LogError | null
}
interface Diagnostics { id: string; logs: LogError[]; troubleshooting: string[] }

const STATUS_META: Record<Channel["status"], { label: string; cls: string }> = {
  connected: { label: "Configured", cls: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30" },
  needs_setup: { label: "Needs setup", cls: "bg-amber-500/15 text-amber-300 border-amber-500/30" },
  planned: { label: "Coming soon", cls: "bg-sc-elevated text-sc-dim border-sc-border" },
}

// Live runtime indicator (the actual "is it connected right now" signal).
const RUNTIME_META: Record<RuntimeState, { label: string; dot: string; text: string; pulse: boolean }> = {
  connected: { label: "Connected", dot: "bg-emerald-400", text: "text-emerald-300", pulse: true },
  connecting: { label: "Connecting", dot: "bg-amber-400", text: "text-amber-300", pulse: true },
  failed: { label: "Failed", dot: "bg-red-400", text: "text-red-300", pulse: false },
  stopped: { label: "Stopped", dot: "bg-sc-border-strong", text: "text-sc-dim", pulse: false },
}

// Channel tiles show each platform's official logo (see BrandLogo).

function RuntimeDot({ c }: { c: Channel }) {
  if (!c.implemented || !c.runtime) return null
  const m = RUNTIME_META[c.runtime]
  return (
    <span className={`inline-flex items-center gap-1.5 text-[11px] font-medium ${m.text}`} title={c.runtime_detail || m.label}>
      <span className="relative flex h-2 w-2">
        {m.pulse && <span className={`animate-ping absolute inline-flex h-full w-full rounded-full ${m.dot} opacity-60`} />}
        <span className={`relative inline-flex rounded-full h-2 w-2 ${m.dot}`} />
      </span>
      {m.label}{c.runtime_detail ? ` · ${c.runtime_detail}` : ""}
    </span>
  )
}

function DiagnosticsPanel({ id }: { id: string }) {
  const { data, isLoading, refetch, isFetching } = useQuery({
    queryKey: ["channel-diag", id],
    queryFn: () => apiFetch<Diagnostics>(`/v1/channels/${id}/diagnostics`),
  })
  return (
    <div className="mt-2 pt-2 border-t border-sc-border space-y-2.5">
      <div className="flex items-center justify-between">
        <span className="text-[10px] uppercase tracking-wide text-sc-dim">Troubleshooting</span>
        <button onClick={() => refetch()} className="flex items-center gap-1 text-[10px] text-sc-accent hover:underline">
          <RefreshCw size={10} className={isFetching ? "animate-spin" : ""} /> Refresh
        </button>
      </div>
      {isLoading ? (
        <div className="flex items-center gap-1.5 text-[11px] text-sc-muted"><Loader2 size={11} className="animate-spin" /> Checking…</div>
      ) : (
        <>
          <ul className="space-y-1">
            {(data?.troubleshooting ?? []).map((t, i) => (
              <li key={i} className="flex items-start gap-1.5 text-[11px] text-sc-text"><span className="text-sc-accent shrink-0">→</span>{t}</li>
            ))}
          </ul>
          <div>
            <span className="text-[10px] uppercase tracking-wide text-sc-dim">Recent activity</span>
            {(data?.logs ?? []).length === 0 ? (
              <p className="text-[11px] text-sc-dim mt-1">No log entries for this channel.</p>
            ) : (
              <div className="mt-1 rounded-md border border-sc-border bg-sc-bg max-h-56 overflow-y-auto divide-y divide-sc-border/50">
                {(data?.logs ?? []).map((l, i) => (
                  <div key={i} className="px-2 py-1.5 flex items-start gap-2">
                    <span className={`text-[9px] font-bold uppercase mt-0.5 shrink-0 ${l.level === "error" ? "text-red-400" : l.level === "warn" ? "text-amber-400" : "text-sc-dim"}`}>{l.level}</span>
                    <span className="text-[11px] text-sc-muted break-words min-w-0">{l.message}</span>
                    <span className="text-[9px] text-sc-meta ml-auto shrink-0 tabular-nums">{new Date(l.at).toLocaleString()}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )
}

function ChannelCard({ c }: { c: Channel }) {
  const qc = useQueryClient()
  const [openSetup, setOpenSetup] = useState(false)
  const [openDiag, setOpenDiag] = useState(false)
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => apiFetch(`/v1/channels/${c.id}`, { method: "PUT", body: JSON.stringify({ enabled }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["channels"] }),
  })
  const meta = STATUS_META[c.status]
  const hasErrors = c.error_count_24h > 0
  return (
    <div className={`rounded-xl border bg-sc-surface p-4 ${c.runtime === "failed" ? "border-red-500/40" : "border-sc-border"}`}>
      <div className="flex items-start gap-3">
        <div className="w-10 h-10 rounded-xl bg-sc-elevated border border-sc-border flex items-center justify-center shrink-0"><BrandLogo id={c.id} /></div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-sm font-semibold text-white">{c.name}</span>
            <span className={`text-[10px] px-1.5 py-0.5 rounded-full border ${meta.cls}`}>{meta.label}</span>
            <RuntimeDot c={c} />
          </div>
          <p className="text-xs text-sc-muted mt-0.5">{c.tagline}</p>
        </div>
        {c.implemented && c.id !== "web" && (
          <div className="shrink-0" title={c.enabled ? "On: the bridge starts when its token is present" : "Off: the bridge stays down even with a token"}>
            <Switch checked={c.enabled} onChange={(v: boolean) => toggle.mutate(v)} />
          </div>
        )}
      </div>

      {c.status === "needs_setup" && c.env_missing.length > 0 && (
        <div className="mt-2.5 flex items-start gap-1.5 text-[11px] text-amber-300">
          <AlertTriangle size={12} className="shrink-0 mt-0.5" />
          <span>Missing: {c.env_missing.map((v) => <code key={v} className="px-1 rounded bg-sc-elevated text-amber-200 mx-0.5">{v}</code>)}</span>
        </div>
      )}
      {hasErrors && (
        <div className="mt-2.5 flex items-start gap-1.5 text-[11px] text-red-300">
          <AlertTriangle size={12} className="shrink-0 mt-0.5" />
          <span>{c.error_count_24h} error{c.error_count_24h === 1 ? "" : "s"}/warnings in 24h{c.last_error ? `. Latest: ${c.last_error.message.slice(0, 90)}` : ""}</span>
        </div>
      )}
      {c.note && <p className="mt-2 text-[11px] text-sc-dim italic">{c.note}</p>}

      <div className="flex items-center gap-3 mt-2.5">
        {(c.steps.length > 0 || c.requirements.length > 0) && (
          <button onClick={() => setOpenSetup((v) => !v)} className="flex items-center gap-1 text-[11px] text-sc-accent hover:underline">
            How to set up <ChevronDown size={11} className={`transition-transform ${openSetup ? "rotate-180" : ""}`} />
          </button>
        )}
        {c.implemented && c.id !== "web" && (
          <button onClick={() => setOpenDiag((v) => !v)} className={`flex items-center gap-1 text-[11px] hover:underline ${hasErrors || c.runtime === "failed" ? "text-red-300" : "text-sc-muted"}`}>
            <Stethoscope size={11} /> Diagnose <ChevronDown size={11} className={`transition-transform ${openDiag ? "rotate-180" : ""}`} />
          </button>
        )}
      </div>

      {openSetup && (c.steps.length > 0 || c.requirements.length > 0) && (
        <div className="mt-2 pt-2 border-t border-sc-border space-y-2">
          {c.requirements.length > 0 && (
            <div className="text-[11px] text-sc-muted">
              <span className="text-sc-dim uppercase tracking-wide text-[10px]">You need</span>
              <ul className="list-disc pl-4 mt-0.5 space-y-0.5">{c.requirements.map((r, i) => <li key={i}>{r}</li>)}</ul>
            </div>
          )}
          {c.steps.length > 0 && (
            <div className="text-[11px] text-sc-muted">
              <span className="text-sc-dim uppercase tracking-wide text-[10px]">Steps</span>
              <ol className="list-decimal pl-4 mt-0.5 space-y-0.5">{c.steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
            </div>
          )}
        </div>
      )}
      {openDiag && <DiagnosticsPanel id={c.id} />}
    </div>
  )
}

export default function Channels() {
  const qc = useQueryClient()
  const { data, isLoading, isFetching } = useQuery({
    queryKey: ["channels"],
    queryFn: () => apiFetch<{ channels: Channel[] }>("/v1/channels"),
    refetchInterval: 15000,
  })
  const channels = data?.channels ?? []
  const connected = channels.filter((c) => c.status === "connected")
  const setup = channels.filter((c) => c.status === "needs_setup")
  const planned = channels.filter((c) => c.status === "planned")

  const liveCount = channels.filter((c) => c.runtime === "connected").length
  const failedCount = channels.filter((c) => c.runtime === "failed").length
  const errorChannels = channels.filter((c) => c.error_count_24h > 0).length

  return (
    <div className="max-w-5xl space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-white flex items-center gap-2"><MessageSquare size={22} className="text-sc-accent" /> Channels</h1>
        <p className="text-sm text-sc-muted mt-1.5 leading-relaxed max-w-3xl">
          Every way to talk to SandCastles, and whether it is actually live right now. Each channel is a bridge:
          connect it once and your assistant answers there, with the same memory and soul as everywhere else.
          The pulsing dot shows the real connection state; open Diagnose on any channel to see its recent
          activity and troubleshoot errors.
        </p>
      </div>

      {/* Health summary bar */}
      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 rounded-xl border border-sc-border bg-sc-bg-raised px-4 py-3">
        <div className="flex items-center gap-2 text-sm">
          <span className="relative flex h-2.5 w-2.5"><span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-60" /><span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-400" /></span>
          <span className="text-white font-semibold">{liveCount}</span> <span className="text-sc-muted">live now</span>
        </div>
        {failedCount > 0 && <div className="text-sm"><span className="text-red-300 font-semibold">{failedCount}</span> <span className="text-sc-muted">failed</span></div>}
        {errorChannels > 0 && <div className="text-sm"><span className="text-amber-300 font-semibold">{errorChannels}</span> <span className="text-sc-muted">with recent errors</span></div>}
        <div className="text-sm text-sc-muted">{channels.length} total channels</div>
        <button onClick={() => qc.invalidateQueries({ queryKey: ["channels"] })} className="ml-auto flex items-center gap-1 text-xs text-sc-accent hover:underline">
          <RefreshCw size={12} className={isFetching ? "animate-spin" : ""} /> Refresh
        </button>
      </div>

      {isLoading && <div className="flex items-center gap-2 text-sm text-sc-muted"><Loader2 size={15} className="animate-spin" /> Loading channels…</div>}

      {connected.length > 0 && (
        <div>
          <h2 className="text-xs font-semibold uppercase tracking-wider text-emerald-400 mb-2 flex items-center gap-1.5"><Check size={12} /> Configured</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">{connected.map((c) => <ChannelCard key={c.id} c={c} />)}</div>
        </div>
      )}
      {setup.length > 0 && (
        <div>
          <h2 className="text-xs font-semibold uppercase tracking-wider text-amber-300 mb-2 flex items-center gap-1.5"><AlertTriangle size={12} /> Ready, needs a token</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">{setup.map((c) => <ChannelCard key={c.id} c={c} />)}</div>
        </div>
      )}
      {planned.length > 0 && (
        <div>
          <h2 className="text-xs font-semibold uppercase tracking-wider text-sc-dim mb-2 flex items-center gap-1.5"><Clock size={12} /> On the roadmap</h2>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">{planned.map((c) => <ChannelCard key={c.id} c={c} />)}</div>
        </div>
      )}
    </div>
  )
}
