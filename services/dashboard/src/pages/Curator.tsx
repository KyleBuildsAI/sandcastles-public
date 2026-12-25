/**
 * Curator — the auto-organizer. Watches chat conversations, understands each
 * one's topic, and files unfiled ones into the best-fit project folder (as
 * suggestions you approve, or automatically when the monitor is on). This page
 * explains it and shows its progress. Backed by /v1/curator/*.
 */
import { useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  Sparkles, Loader2, CheckCircle2, ArrowRight, Zap, Clock, RefreshCw,
  Check, X, Folder, Bot, ShieldCheck, Eye,
} from "../components/lucide"

// Shapes come from the API's contract schemas (the same zod schemas the API
// validates with) - imported type-only, so nothing is bundled. No local
// re-declarations to drift out of sync.
import type {
  CuratorConfigT as Config,
  CuratorStatusT as Status,
  CuratorSuggestionT as Suggestion,
  CuratorScanResultT as ScanResult,
} from "@contracts/curator"

function confColor(c: number): string {
  if (c >= 0.8) return "text-emerald-300 bg-emerald-500/10 border-emerald-500/30"
  if (c >= 0.6) return "text-amber-300 bg-amber-500/10 border-amber-500/30"
  return "text-sc-dim bg-sc-elevated border-sc-border"
}
function ago(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime()
  const m = Math.round(ms / 60000)
  if (m < 1) return "just now"
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" })
}

export default function Curator() {
  const qc = useQueryClient()
  const [suggestions, setSuggestions] = useState<Suggestion[] | null>(null)
  const [scanning, setScanning] = useState(false)
  const [scanNote, setScanNote] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState<Set<string>>(new Set())

  const { data: status, isLoading } = useQuery({ queryKey: ["curator-status"], queryFn: () => apiFetch<Status>("/v1/curator/status"), refetchInterval: 15_000 })
  const config = status?.config
  const counts = status?.counts
  const refetch = () => qc.invalidateQueries({ queryKey: ["curator-status"] })

  const scan = async () => {
    setScanning(true); setScanNote(null)
    try {
      const r = await apiFetch<ScanResult>("/v1/curator/scan", { method: "POST", body: JSON.stringify({ apply: false }) })
      setDismissed(new Set())
      setSuggestions(r.suggestions)
      setScanNote(r.folders === 0 ? "No folders yet — create a folder in the chat sidebar first, then the Curator has somewhere to file things." : r.scanned === 0 ? "Nothing unfiled to sort. You're all tidy." : `Scanned ${r.scanned} unfiled chat${r.scanned === 1 ? "" : "s"}, found ${r.suggestions.length} confident match${r.suggestions.length === 1 ? "" : "es"}.`)
      refetch()
    } catch (err) {
      setScanNote(err instanceof Error ? err.message : String(err))
    } finally { setScanning(false) }
  }

  const applyOne = useMutation({
    mutationFn: (s: Suggestion) => apiFetch("/v1/curator/apply", { method: "POST", body: JSON.stringify({ conversation_id: s.conversation_id, project_id: s.to_project_id, reason: s.reason, confidence: s.confidence }) }),
    onSuccess: (_d, s) => { setDismissed((prev) => new Set(prev).add(s.conversation_id)); refetch() },
  })

  const saveConfig = useMutation({
    mutationFn: (patch: Partial<Config>) => apiFetch<Config>("/v1/curator/config", { method: "PUT", body: JSON.stringify(patch) }),
    onSuccess: () => refetch(),
  })

  const pending = (suggestions ?? []).filter((s) => !dismissed.has(s.conversation_id))
  const filedPct = counts && counts.total > 0 ? Math.round((counts.filed / counts.total) * 100) : 0

  const applyAll = async () => {
    for (const s of pending.filter((x) => x.confidence >= (config?.confidence_threshold ?? 0.75))) {
      await applyOne.mutateAsync(s)
    }
  }

  return (
    <div className="max-w-5xl space-y-10 pb-16">
      {/* ── Hero (plain English) ──────────────────────────────────────── */}
      <section className="relative overflow-hidden rounded-2xl border border-sc-border bg-gradient-to-br from-sc-accent-strong/15 via-sc-surface to-sc-surface p-6 sm:p-8">
        <div className="flex items-center gap-2 mb-3">
          <span className="inline-flex items-center justify-center w-9 h-9 rounded-xl bg-sc-accent/15 text-sc-accent"><Folder size={20} /></span>
          <span className="text-[11px] uppercase tracking-widest text-sc-accent font-semibold">New</span>
        </div>
        <h1 className="text-3xl sm:text-4xl font-bold text-white mb-3">Curator</h1>
        <p className="text-base sm:text-lg text-sc-text leading-relaxed max-w-3xl">
          <span className="text-white font-semibold">Keep your chats tidy without lifting a finger.</span> The Curator
          reads through your conversations, works out what each one is about, and files the loose ones into the right
          folder for you — the same way you'd sort a messy desk, but automatically.
        </p>
        <p className="text-sm text-sc-muted leading-relaxed max-w-3xl mt-3">
          Leave it in suggest mode to approve each move, or turn on the monitor and it quietly keeps everything sorted
          in the background. It only files a chat when it's genuinely confident where it belongs.
        </p>
        <div className="flex flex-wrap gap-2 mt-5">
          <button onClick={scan} disabled={scanning} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50">
            {scanning ? <><Loader2 size={15} className="animate-spin" /> Scanning…</> : <><RefreshCw size={15} /> Scan now</>}
          </button>
          <a href="#progress" className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm bg-sc-elevated text-sc-text-bright hover:bg-sc-border-strong">See progress <ArrowRight size={14} /></a>
        </div>
      </section>

      {/* ── Stats ─────────────────────────────────────────────────────── */}
      <section className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {[
          { label: "Filed", value: counts?.filed ?? 0, tone: "text-emerald-300" },
          { label: "Unfiled", value: counts?.unfiled ?? 0, tone: "text-amber-300" },
          { label: "Folders", value: counts?.folders ?? 0, tone: "text-sc-accent" },
          { label: "Total chats", value: counts?.total ?? 0, tone: "text-sc-text-bright" },
        ].map((s) => (
          <div key={s.label} className="p-4 rounded-xl border border-sc-border bg-sc-surface">
            <div className={`text-2xl font-bold ${s.tone}`}>{s.value}</div>
            <div className="text-xs text-sc-dim mt-0.5">{s.label}</div>
          </div>
        ))}
        <div className="col-span-2 lg:col-span-4">
          <div className="flex items-center justify-between text-xs text-sc-dim mb-1">
            <span>{filedPct}% of your chats are filed</span>
            {config?.last_scan_at && <span>last scan {ago(config.last_scan_at)}</span>}
          </div>
          <div className="h-2 rounded-full bg-sc-elevated overflow-hidden">
            <div className="h-full bg-emerald-500/70 transition-all" style={{ width: `${filedPct}%` }} />
          </div>
        </div>
      </section>

      {/* ── How it works ──────────────────────────────────────────────── */}
      <section className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {[
          { icon: Eye, name: "Watches", text: "Looks at conversations that aren't in a folder yet." },
          { icon: Bot, name: "Understands", text: "Reads each one and works out its topic in a single cheap pass." },
          { icon: Folder, name: "Files", text: "Moves it into the best-fit folder — with you, or on its own." },
        ].map((s) => (
          <div key={s.name} className="p-4 rounded-xl border border-sc-border bg-sc-surface">
            <span className="inline-flex items-center justify-center w-9 h-9 rounded-lg mb-3 bg-sc-accent/10 text-sc-accent"><s.icon size={18} /></span>
            <div className="text-sm font-semibold text-white mb-1">{s.name}</div>
            <p className="text-xs text-sc-dim leading-relaxed">{s.text}</p>
          </div>
        ))}
      </section>

      {/* ── Suggestions (from a scan) ─────────────────────────────────── */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-white">Suggested moves</h2>
          {pending.length > 0 && (
            <button onClick={applyAll} disabled={applyOne.isPending} className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50">
              <Check size={13} /> File all confident
            </button>
          )}
        </div>
        {scanNote && <p className="text-xs text-sc-muted">{scanNote}</p>}
        {suggestions === null ? (
          <div className="p-8 rounded-xl border border-dashed border-sc-border bg-sc-surface text-center">
            <RefreshCw size={26} className="mx-auto mb-3 text-sc-meta" />
            <div className="text-sm font-medium text-white mb-1">Run a scan to see what's sortable</div>
            <p className="text-xs text-sc-dim">The Curator will read your unfiled chats and suggest a home for each.</p>
          </div>
        ) : pending.length === 0 ? (
          <div className="p-8 rounded-xl border border-dashed border-sc-border bg-sc-surface text-center">
            <CheckCircle2 size={26} className="mx-auto mb-3 text-emerald-400" />
            <div className="text-sm font-medium text-white mb-1">Nothing waiting</div>
            <p className="text-xs text-sc-dim">Every confident match has been filed. Run another scan any time.</p>
          </div>
        ) : (
          <div className="space-y-2">
            {pending.map((s) => (
              <div key={s.conversation_id} className="flex items-center gap-3 p-3 rounded-xl border border-sc-border bg-sc-surface">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-sm text-white font-medium truncate">
                    <span className="truncate">{s.title || "Untitled chat"}</span>
                  </div>
                  <div className="flex items-center gap-1.5 text-xs text-sc-dim mt-0.5 flex-wrap">
                    <ArrowRight size={11} /> <Folder size={11} className="text-sc-accent" /> <span className="text-sc-text">{s.to_project_name}</span>
                    <span className={`ml-1 text-[10px] px-1.5 py-0.5 rounded-full border ${confColor(s.confidence)}`}>{Math.round(s.confidence * 100)}% sure</span>
                  </div>
                  {s.reason && <p className="text-[11px] text-sc-meta mt-1 line-clamp-1">{s.reason}</p>}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button onClick={() => applyOne.mutate(s)} disabled={applyOne.isPending} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50">
                    <Check size={12} /> File
                  </button>
                  <button onClick={() => setDismissed((prev) => new Set(prev).add(s.conversation_id))} className="p-1.5 rounded-lg text-sc-meta hover:text-sc-text hover:bg-sc-elevated" title="Skip">
                    <X size={13} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ── Monitor settings ──────────────────────────────────────────── */}
      <section className="space-y-3">
        <h2 className="text-lg font-semibold text-white">The monitor</h2>
        <div className="rounded-xl border border-sc-border bg-sc-surface divide-y divide-sc-border/70">
          <label className="flex items-center justify-between gap-3 p-4 cursor-pointer">
            <div>
              <div className="text-sm font-medium text-sc-text-bright flex items-center gap-2"><Clock size={14} className="text-sc-accent" /> Keep sorting in the background</div>
              <p className="text-xs text-sc-dim mt-0.5">Scan every {config?.interval_hours ?? 6} hours and surface new suggestions automatically.</p>
            </div>
            <input type="checkbox" checked={config?.enabled ?? false} disabled={saveConfig.isPending} onChange={(e) => saveConfig.mutate({ enabled: e.target.checked })} className="w-5 h-5 accent-sc-accent shrink-0" />
          </label>
          <label className="flex items-center justify-between gap-3 p-4 cursor-pointer">
            <div>
              <div className="text-sm font-medium text-sc-text-bright flex items-center gap-2"><Zap size={14} className="text-amber-400" /> File automatically</div>
              <p className="text-xs text-sc-dim mt-0.5">Move confident matches without asking. Off = suggestions only, you approve each.</p>
            </div>
            <input type="checkbox" checked={config?.auto_apply ?? false} disabled={saveConfig.isPending} onChange={(e) => saveConfig.mutate({ auto_apply: e.target.checked })} className="w-5 h-5 accent-sc-accent shrink-0" />
          </label>
          <div className="p-4">
            <div className="flex items-center justify-between mb-2">
              <div className="text-sm font-medium text-sc-text-bright flex items-center gap-2"><ShieldCheck size={14} className="text-emerald-400" /> Confidence needed to auto-file</div>
              <span className="text-sm font-mono text-sc-accent">{Math.round((config?.confidence_threshold ?? 0.75) * 100)}%</span>
            </div>
            <input type="range" min={50} max={95} step={5} value={Math.round((config?.confidence_threshold ?? 0.75) * 100)} disabled={saveConfig.isPending}
              onChange={(e) => saveConfig.mutate({ confidence_threshold: Number(e.target.value) / 100 })}
              className="w-full accent-sc-accent" />
            <p className="text-[11px] text-sc-meta mt-1">Higher = only very sure moves happen on their own. Anything below still shows up as a suggestion.</p>
          </div>
        </div>
      </section>

      {/* ── Progress feed ─────────────────────────────────────────────── */}
      <section id="progress" className="space-y-3 scroll-mt-6">
        <h2 className="text-lg font-semibold text-white">Progress</h2>
        {isLoading ? (
          <div className="flex items-center justify-center h-20 text-sc-dim"><Loader2 size={20} className="animate-spin" /></div>
        ) : (status?.log.length ?? 0) === 0 ? (
          <div className="p-8 rounded-xl border border-dashed border-sc-border bg-sc-surface text-center">
            <Folder size={26} className="mx-auto mb-3 text-sc-meta" />
            <div className="text-sm font-medium text-white mb-1">No moves yet</div>
            <p className="text-xs text-sc-dim">Once the Curator files a chat, it shows up here with the reason.</p>
          </div>
        ) : (
          <div className="rounded-xl border border-sc-border bg-sc-surface divide-y divide-sc-border/70">
            {status!.log.map((l) => (
              <div key={l.id} className="flex items-start gap-3 p-3">
                <span className={`mt-0.5 shrink-0 w-6 h-6 rounded-full flex items-center justify-center ${l.auto ? "bg-amber-500/15 text-amber-300" : "bg-emerald-500/15 text-emerald-300"}`}>
                  {l.auto ? <Zap size={12} /> : <Check size={12} />}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-sm text-sc-text truncate">
                    <span className="text-white font-medium">{l.conversation_title || "Untitled chat"}</span>
                    <ArrowRight size={11} className="inline mx-1 text-sc-meta" />
                    <span className="text-sc-accent">{l.to_project_name}</span>
                  </div>
                  {l.reason && <p className="text-[11px] text-sc-dim line-clamp-1">{l.reason}</p>}
                  <div className="text-[10px] text-sc-meta mt-0.5">
                    {l.auto ? "auto-filed" : "you approved"}
                    {l.confidence != null && ` · ${Math.round(l.confidence * 100)}% sure`}
                    {" · "}{ago(l.created_at)}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* ── Guardrail note ────────────────────────────────────────────── */}
      <section className="rounded-xl border border-sc-border bg-sc-surface p-4 flex items-start gap-3">
        <Sparkles size={18} className="shrink-0 text-sc-accent mt-0.5" />
        <p className="text-xs text-sc-dim leading-relaxed">
          <span className="text-sc-text font-medium">Nothing is ever deleted.</span> The Curator only changes which
          folder a chat lives in, classifies on a fast, cheap model, and skips anything it isn't sure about. You can
          move a chat back any time from the chat sidebar.
        </p>
      </section>
    </div>
  )
}
