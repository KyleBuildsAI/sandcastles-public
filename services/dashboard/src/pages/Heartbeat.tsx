import { useState, useEffect } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { apiFetch } from "../lib/api"
import { HeartPulse, Check, Loader2, Save, Play, AlertTriangle, Moon, Bell } from "../components/lucide"
import { isPushSupported, subscribeToPush, getCurrentSubscription } from "../lib/push"
import Switch from "../components/ui/Switch"

interface Config { enabled: boolean; interval_minutes: number; checklist: string; quiet_enabled: boolean; quiet_start: number; quiet_end: number; notify_push: boolean; last_beat_at: string | null }
interface Beat { id: string; status: "running" | "ok" | "attention" | "error"; trigger: string; result: string | null; quiet_hours: boolean; duration_ms: number | null; created_at: string }
interface Payload { config: Config; next_beat_at: string | null; beats: Beat[] }

const HOURS = Array.from({ length: 24 }, (_, i) => i)
const hourLabel = (h: number) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? "AM" : "PM"}`

// Interval presets for the dropdown, in minutes.
const INTERVALS: Array<{ v: number; label: string }> = [
  { v: 5, label: "5 minutes" }, { v: 10, label: "10 minutes" }, { v: 15, label: "15 minutes" },
  { v: 30, label: "30 minutes" }, { v: 60, label: "1 hour" }, { v: 120, label: "2 hours" },
  { v: 240, label: "4 hours" }, { v: 360, label: "6 hours" }, { v: 720, label: "12 hours" },
  { v: 1440, label: "24 hours" },
]
const intervalLabel = (m: number) => INTERVALS.find((i) => i.v === m)?.label ?? `${m} min`

/**
 * Per-device push enrollment. Web push is a browser+device grant, so each
 * phone/desktop that wants heartbeat pings must subscribe once. Shows the
 * state of THIS device and an Enable button; the toggle above controls
 * whether the server sends at all.
 */
function PushEnableRow() {
  const supported = isPushSupported()
  const [subscribed, setSubscribed] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    if (!supported) { setSubscribed(false); return }
    getCurrentSubscription().then((s) => setSubscribed(!!s && Notification.permission === "granted"))
  }, [supported])

  const enable = async () => {
    setBusy(true); setErr(null)
    const r = await subscribeToPush()
    setBusy(false)
    if (r.ok) setSubscribed(true)
    else setErr(r.message ?? "Could not enable notifications on this device.")
  }

  if (!supported) {
    return <p className="mt-1 text-[11px] text-sc-dim">This browser does not support push notifications. On iPhone, add SandCastles to your Home Screen first, then enable it there.</p>
  }
  return (
    <div className="mt-1 flex items-center gap-2 flex-wrap">
      {subscribed ? (
        <span className="flex items-center gap-1.5 text-[11px] text-emerald-400"><Check size={12} /> This device will receive heartbeat notifications.</span>
      ) : (
        <>
          <button onClick={enable} disabled={busy}
            className="flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-md border border-sc-accent/40 text-sc-accent hover:bg-sc-accent/10 disabled:opacity-50">
            {busy ? <Loader2 size={12} className="animate-spin" /> : <Bell size={12} />} Enable notifications on this device
          </button>
          <span className="text-[11px] text-sc-dim">Do this on each phone or computer you want pinged.</span>
        </>
      )}
      {err && <span className="text-[11px] text-sc-error w-full">{err}</span>}
    </div>
  )
}

export default function Heartbeat() {
  const qc = useQueryClient()
  const [form, setForm] = useState<Config | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  const { data } = useQuery({
    queryKey: ["heartbeat"],
    queryFn: () => apiFetch<Payload>("/v1/heartbeat"),
    refetchInterval: (q) => ((q.state.data as Payload | undefined)?.beats?.some((b) => b.status === "running") ? 2000 : 15000),
  })

  useEffect(() => { if (data && form === null) setForm(data.config) }, [data, form])

  const save = useMutation({
    mutationFn: (patch: Partial<Config>) => apiFetch<{ config: Config }>("/v1/heartbeat/config", { method: "PUT", body: JSON.stringify(patch) }),
    onSuccess: (r) => { setForm(r.config); setSavedAt(Date.now()); qc.invalidateQueries({ queryKey: ["heartbeat"] }) },
  })
  const beatNow = useMutation({
    mutationFn: () => apiFetch("/v1/heartbeat/beat-now", { method: "POST" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["heartbeat"] }),
  })

  const beats = data?.beats ?? []
  const running = beats.some((b) => b.status === "running")
  const enabled = data?.config.enabled ?? false
  const lastAttention = beats.find((b) => b.status === "attention")

  const set = <K extends keyof Config>(k: K, v: Config[K]) => { setForm((f) => (f ? { ...f, [k]: v } : f)); setSavedAt(null) }

  return (
    <div className="max-w-4xl space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-white flex items-center gap-2"><HeartPulse size={22} className="text-sc-accent" /> Heartbeat</h1>
        <p className="text-sm text-sc-muted mt-1.5 leading-relaxed max-w-3xl">
          A pulse for your assistant, in the spirit of OpenClaw's heartbeat. On a schedule it quietly wakes up,
          reads your checklist, looks at what's happening in SandCastles, and only speaks up if something
          genuinely needs you. If everything is fine it says <code className="text-sc-accent text-xs">HEARTBEAT_OK</code> and
          goes back to sleep. Set how often it checks, optionally add quiet hours, and turn on push to get
          pinged on your phone or desktop when something needs you.
        </p>
      </div>

      {/* Status hero */}
      <div className="rounded-xl border border-sc-border bg-sc-surface p-5">
        <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
          <div className="flex items-center gap-3">
            <span className={`relative flex h-3.5 w-3.5 ${enabled ? "" : "opacity-40"}`}>
              {enabled && <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-sc-accent opacity-60" />}
              <span className={`relative inline-flex rounded-full h-3.5 w-3.5 ${enabled ? "bg-sc-accent" : "bg-sc-border-strong"}`} />
            </span>
            <div>
              <div className="text-sm font-semibold text-white">{enabled ? "Beating" : "Paused"}</div>
              <div className="text-[11px] text-sc-dim">every {intervalLabel(data?.config.interval_minutes ?? 30)}</div>
            </div>
          </div>
          <div className="text-xs text-sc-muted">
            <div>Last beat: <span className="text-sc-text">{data?.config.last_beat_at ? new Date(data.config.last_beat_at).toLocaleString() : "never"}</span></div>
            <div>Next beat: <span className="text-sc-text">{enabled && data?.next_beat_at ? new Date(data.next_beat_at).toLocaleString() : "-"}</span></div>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <button onClick={() => beatNow.mutate()} disabled={running || beatNow.isPending}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm border border-sc-border text-sc-text hover:bg-sc-hover disabled:opacity-50">
              {running ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />} {running ? "Beating…" : "Beat now"}
            </button>
            <button onClick={() => save.mutate({ enabled: !enabled })} disabled={save.isPending}
              className={`px-3.5 py-1.5 rounded-lg text-sm font-medium ${enabled ? "border border-sc-border text-sc-muted hover:bg-sc-hover" : "bg-sc-accent text-white hover:bg-sc-accent-hover"} disabled:opacity-50`}>
              {enabled ? "Pause" : "Start heartbeat"}
            </button>
          </div>
        </div>
        {lastAttention && (
          <div className="mt-4 p-3 rounded-lg bg-amber-500/10 border border-amber-500/30">
            <div className="flex items-center gap-1.5 text-xs font-medium text-amber-300 mb-1"><AlertTriangle size={13} /> Last thing it flagged ({new Date(lastAttention.created_at).toLocaleString()})</div>
            <div className="text-sm text-sc-text [&_p]:my-1"><ReactMarkdown remarkPlugins={[remarkGfm]}>{lastAttention.result ?? ""}</ReactMarkdown></div>
          </div>
        )}
        {beatNow.isError && <p className="text-xs text-sc-error mt-2">{(beatNow.error as Error).message}</p>}
      </div>

      {/* Config */}
      {form && (
        <div className="rounded-xl border border-sc-border bg-sc-surface p-5 space-y-4">
          <h2 className="text-base font-semibold text-white">Checklist &amp; settings</h2>
          <div>
            <label className="text-sm font-medium text-white block mb-1">What should it check on every beat?</label>
            <p className="text-xs text-sc-dim mb-2">Plain instructions, like a note to an assistant. It follows this strictly on each pulse.</p>
            <textarea value={form.checklist} onChange={(e) => set("checklist", e.target.value)} rows={9}
              className="w-full bg-sc-elevated border border-sc-border-strong rounded-lg px-3 py-2 text-sm text-sc-text-bright font-mono focus:outline-none focus:ring-1 focus:ring-sc-accent" />
          </div>
          <div className="flex flex-wrap items-end gap-x-6 gap-y-4">
            <label className="text-xs text-sc-muted">
              <span className="block mb-1">Beat every</span>
              <select value={form.interval_minutes} onChange={(e) => set("interval_minutes", parseInt(e.target.value, 10))}
                className="bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sm text-sc-text">
                {INTERVALS.map((i) => <option key={i.v} value={i.v}>{i.label}</option>)}
              </select>
            </label>
            <div className="text-xs text-sc-muted">
              <span className="mb-1 flex items-center gap-1.5"><Moon size={11} /> Quiet hours
                <span className="ml-1"><Switch checked={form.quiet_enabled} onChange={(v: boolean) => set("quiet_enabled", v)} /></span>
              </span>
              {form.quiet_enabled ? (
                <span className="flex items-center gap-1.5">
                  <select value={form.quiet_start} onChange={(e) => set("quiet_start", parseInt(e.target.value, 10))}
                    className="bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sm text-sc-text">
                    {HOURS.map((h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
                  </select>
                  to
                  <select value={form.quiet_end} onChange={(e) => set("quiet_end", parseInt(e.target.value, 10))}
                    className="bg-sc-elevated border border-sc-border-strong rounded px-2 py-1.5 text-sm text-sc-text">
                    {HOURS.map((h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
                  </select>
                </span>
              ) : (
                <span className="text-sc-dim">Off - it can notify you any time.</span>
              )}
            </div>
            <div className="text-xs text-sc-muted">
              <span className="mb-1 flex items-center gap-1.5"><Bell size={11} /> Push notifications
                <span className="ml-1"><Switch checked={form.notify_push} onChange={(v: boolean) => set("notify_push", v)} /></span>
              </span>
              <span className="text-sc-dim">{form.notify_push ? "Push to your devices when a beat needs you." : "No push; check the beat log here."}</span>
            </div>
            <div className="ml-auto flex items-center gap-2.5">
              {savedAt && <span className="flex items-center gap-1 text-xs text-emerald-400"><Check size={13} /> Saved</span>}
              <button onClick={() => save.mutate({ interval_minutes: form.interval_minutes, checklist: form.checklist, quiet_enabled: form.quiet_enabled, quiet_start: form.quiet_start, quiet_end: form.quiet_end, notify_push: form.notify_push })}
                disabled={save.isPending}
                className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-sm font-medium bg-sc-accent text-white hover:bg-sc-accent-hover disabled:opacity-50">
                {save.isPending ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save
              </button>
            </div>
          </div>
          {form.notify_push && <PushEnableRow />}
          {save.isError && <p className="text-xs text-sc-error">{(save.error as Error).message}</p>}
        </div>
      )}

      {/* Beat log */}
      <div className="rounded-xl border border-sc-border bg-sc-surface p-5">
        <h2 className="text-base font-semibold text-white mb-3">Recent beats</h2>
        {beats.length === 0 && <p className="text-sm text-sc-dim">No beats yet. Start the heartbeat or press "Beat now".</p>}
        <div className="space-y-2">
          {beats.map((b) => (
            <BeatRow key={b.id} beat={b} />
          ))}
        </div>
      </div>
    </div>
  )
}

function BeatRow({ beat }: { beat: Beat }) {
  const [open, setOpen] = useState(false)
  const ok = beat.status === "ok"
  const attention = beat.status === "attention"
  const expandable = attention || beat.status === "error"
  return (
    <div className={`rounded-lg border p-2.5 ${attention ? "border-amber-500/40 bg-amber-500/[0.06]" : "border-sc-border bg-sc-bg-raised"}`}>
      <button onClick={() => expandable && setOpen((v) => !v)} className={`w-full flex items-center gap-2.5 text-left ${expandable ? "cursor-pointer" : "cursor-default"}`}>
        {beat.status === "running" && <Loader2 size={14} className="animate-spin text-sc-accent shrink-0" />}
        {ok && <Check size={14} className="text-emerald-400 shrink-0" />}
        {attention && <AlertTriangle size={14} className="text-amber-300 shrink-0" />}
        {beat.status === "error" && <AlertTriangle size={14} className="text-red-400 shrink-0" />}
        <span className="text-sm text-sc-text">
          {beat.status === "running" ? "Beating…" : ok ? "All quiet" : attention ? (beat.result ?? "").split("\n")[0].slice(0, 100) : "Beat failed"}
        </span>
        <span className="ml-auto shrink-0 flex items-center gap-2 text-[10px] text-sc-dim">
          {beat.quiet_hours && <Moon size={10} />}
          {beat.trigger === "manual" && <span className="px-1.5 py-0.5 rounded-full border border-sc-border">manual</span>}
          {new Date(beat.created_at).toLocaleString()}
        </span>
      </button>
      {open && expandable && beat.result && (
        <div className="mt-2 pt-2 border-t border-sc-border text-sm text-sc-text [&_p]:my-1.5 [&_ul]:pl-5 [&_ul]:list-disc">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{beat.result}</ReactMarkdown>
        </div>
      )}
    </div>
  )
}
