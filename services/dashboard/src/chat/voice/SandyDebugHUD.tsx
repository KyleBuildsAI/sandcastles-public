/**
 * SandyDebugHUD - heavy persistent telemetry. Sticky fields and the
 * event log do NOT clear on disconnect, so a sub-second session is
 * still fully readable AFTER the close.
 *
 * Layout:
 *   - Sticky HUD: state, mic capturing yes/no + numeric RMS + bar,
 *     session duration since ready, time-to-ready, mic sampleRate +
 *     channels, outgoing audio encoding/SR, frames sent / received,
 *     total bytes in/out, last close code+reason, last error,
 *     voice model id.
 *   - Event log: scrolling timestamped list of every meaningful
 *     event; "Copy debug log" copies all of it to clipboard.
 */
import { useEffect, useRef, useState } from "react"
import type { SandyVoiceState, SandyLevels, SandyTelemetry, SandyEvent } from "./useSandyVoice"

interface Props {
  state: SandyVoiceState
  levelsRef: { readonly current: { levels: SandyLevels } }
  telemetryRef: { readonly current: { telemetry: SandyTelemetry } }
  eventsRef: { readonly current: SandyEvent[] }
  /** Piece RT-Visual - server-pushed status of the realtime parallel
   *  visual layer. Null on pipeline paths (visual is synchronous). */
  visualLayerStatus?: {
    status: "classifying" | "building" | "done" | "failed"
    intent?: string
    latency_ms?: number
    error?: string
    detail?: string
  } | null
  /** Which smart model produced the latest visual + its latency. Set on
   *  BOTH paths (pipeline response headers/JSON + realtime visual frame). */
  visualMeta?: { model?: string; latencyMs?: number } | null
}

const POLL_MS = 250

const INITIAL: SandyTelemetry = {
  wsState: "idle",
  lastCloseCode: null,
  lastCloseReason: "",
  framesSentToServer: 0,
  framesReceivedFromServer: 0,
  totalAudioBytesReceived: 0,
  totalAudioBytesSent: 0,
  voiceModel: null,
  lastError: null,
  micCapturing: false,
  micSampleRate: null,
  micChannelCount: null,
  audioContextSampleRate: null,
  outgoingEncoding: null,
  outgoingSampleRate: null,
  sessionStartedAtMs: null,
  readyAtMs: null,
  firstOutFrameAtMs: null,
  firstInFrameAtMs: null,
}

function fmtMs(ms: number | null): string {
  if (ms === null) return "-"
  if (ms < 1000) return ms + "ms"
  return (ms / 1000).toFixed(2) + "s"
}

function fmtBytes(b: number): string {
  if (b < 1024) return b + "B"
  if (b < 1048576) return (b / 1024).toFixed(1) + "KB"
  return (b / 1048576).toFixed(2) + "MB"
}

export default function SandyDebugHUD({ state, levelsRef, telemetryRef, eventsRef, visualLayerStatus, visualMeta }: Props) {
  const [t, setT] = useState<SandyTelemetry>(INITIAL)
  const [events, setEvents] = useState<SandyEvent[]>([])
  const [copied, setCopied] = useState(false)
  const barRef = useRef<HTMLDivElement | null>(null)
  const rmsTextRef = useRef<HTMLSpanElement | null>(null)
  const durTextRef = useRef<HTMLSpanElement | null>(null)
  const logScrollRef = useRef<HTMLDivElement | null>(null)
  const rafRef = useRef<number | null>(null)

  useEffect(() => {
    const id = setInterval(() => {
      setT({ ...telemetryRef.current.telemetry })
      // Snapshot copy so React sees a new array reference.
      setEvents(eventsRef.current.slice())
    }, POLL_MS)
    return () => clearInterval(id)
  }, [eventsRef, telemetryRef])

  // Auto-scroll the event log to the latest line when new events arrive.
  useEffect(() => {
    const el = logScrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [events])

  // rAF-driven: RMS bar/text + session-duration counter (no React renders).
  useEffect(() => {
    let cancelled = false
    const tick = () => {
      if (cancelled) return
      const v = Math.min(1, Math.max(0, levelsRef.current.levels.micRms))
      if (barRef.current) barRef.current.style.width = (v * 100).toFixed(1) + "%"
      if (rmsTextRef.current) rmsTextRef.current.textContent = v.toFixed(3)
      // Session duration since ready (or 0 if never reached ready)
      const tel = telemetryRef.current.telemetry
      if (durTextRef.current) {
        if (tel.readyAtMs !== null) {
          const d = Date.now() - tel.readyAtMs
          durTextRef.current.textContent = (d / 1000).toFixed(1) + "s"
        } else {
          durTextRef.current.textContent = "-"
        }
      }
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
    return () => {
      cancelled = true
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    }
  }, [levelsRef, telemetryRef])

  const copyLog = async () => {
    const tel = telemetryRef.current.telemetry
    const header = [
      "# Sandy debug log",
      `state=${state}`,
      `voiceModel=${tel.voiceModel ?? "-"}`,
      `mic=${tel.micSampleRate ?? "?"}Hz/${tel.micChannelCount ?? "?"}ch  audioCtx=${tel.audioContextSampleRate ?? "?"}Hz`,
      `outgoing=${tel.outgoingEncoding ?? "?"}@${tel.outgoingSampleRate ?? "?"}Hz`,
      `framesSent=${tel.framesSentToServer} bytesOut=${tel.totalAudioBytesSent}`,
      `framesRecv=${tel.framesReceivedFromServer} bytesIn=${tel.totalAudioBytesReceived}`,
      `timeToReady=${tel.sessionStartedAtMs && tel.readyAtMs ? tel.readyAtMs - tel.sessionStartedAtMs + "ms" : "-"}`,
      `firstOutFrameAfterReady=${tel.readyAtMs && tel.firstOutFrameAtMs ? tel.firstOutFrameAtMs - tel.readyAtMs + "ms" : "-"}`,
      `firstInFrameAfterReady=${tel.readyAtMs && tel.firstInFrameAtMs ? tel.firstInFrameAtMs - tel.readyAtMs + "ms" : "-"}`,
      `lastClose=${tel.lastCloseCode ?? "-"} ${tel.lastCloseReason || ""}`,
      `lastError=${tel.lastError ?? "-"}`,
      "",
      "# Events (t = ms since session start)",
    ].join("\n")
    const body = eventsRef.current
      .map((e) => `[${String(e.t).padStart(6)} ms] ${e.tag}${e.detail ? "  " + e.detail : ""}`)
      .join("\n")
    const all = header + "\n" + body
    try {
      await navigator.clipboard.writeText(all)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Fallback: select-all in a textarea.
      const ta = document.createElement("textarea")
      ta.value = all
      document.body.appendChild(ta)
      ta.select()
      try { document.execCommand("copy"); setCopied(true); setTimeout(() => setCopied(false), 1500) } catch { /* ignore */ }
      document.body.removeChild(ta)
    }
  }

  const timeToReady = t.sessionStartedAtMs && t.readyAtMs ? t.readyAtMs - t.sessionStartedAtMs : null
  const firstOutAfterReady = t.readyAtMs && t.firstOutFrameAtMs ? t.firstOutFrameAtMs - t.readyAtMs : null
  const firstInAfterReady = t.readyAtMs && t.firstInFrameAtMs ? t.firstInFrameAtMs - t.readyAtMs : null

  return (
    <div
      role="region"
      aria-label="Sandy debug HUD"
      className="w-full rounded-lg border border-sc-border bg-sc-bg-raised/90 p-3 text-xs text-sc-text-secondary font-mono"
      style={{ pointerEvents: "auto" }}
    >
      <div className="flex items-center justify-between mb-2">
        <span className="text-sc-muted">SANDY DEBUG (sticky - survives close)</span>
        <button
          type="button"
          onClick={copyLog}
          className={`px-2 py-0.5 rounded text-[10px] border ${copied ? "border-emerald-500 text-emerald-300" : "border-sc-border-strong text-sc-muted hover:text-white hover:border-white"}`}
        >
          {copied ? "Copied!" : "Copy debug log"}
        </button>
      </div>

      <HudRow label="state"            value={state} />
      <HudRow label="ws state"         value={t.wsState} />
      <HudRow label="mic capturing"    value={t.micCapturing ? "yes" : "no"} />
      <div className="flex items-center justify-between gap-3 py-0.5">
        <span className="text-sc-dim">mic RMS</span>
        <span ref={rmsTextRef} className="text-white tabular-nums">0.000</span>
      </div>
      <div className="h-2 rounded-full bg-sc-hover overflow-hidden my-1">
        <div ref={barRef} className="h-full bg-[#fde68a]" style={{ width: "0%", transition: "background-color 120ms" }} />
      </div>

      <HudRow label="time-to-ready"    value={fmtMs(timeToReady)} />
      <div className="flex items-center justify-between gap-3 py-0.5">
        <span className="text-sc-dim">session since ready</span>
        <span ref={durTextRef} className="text-white tabular-nums">-</span>
      </div>
      <HudRow label="1st out after ready" value={fmtMs(firstOutAfterReady)} />
      <HudRow label="1st in after ready"  value={fmtMs(firstInAfterReady)} />

      <HudRow label="mic format"       value={t.micSampleRate ? `${t.micSampleRate}Hz / ${t.micChannelCount ?? "?"}ch` : "-"} />
      <HudRow label="audioCtx SR"      value={t.audioContextSampleRate ? `${t.audioContextSampleRate}Hz` : "-"} />
      <HudRow label="outgoing audio"   value={t.outgoingEncoding ? `${t.outgoingEncoding} @ ${t.outgoingSampleRate}Hz` : "-"} />
      <HudRow label="frames sent"      value={String(t.framesSentToServer) + "  (" + fmtBytes(t.totalAudioBytesSent) + ")"} />
      <HudRow label="frames received"  value={String(t.framesReceivedFromServer) + "  (" + fmtBytes(t.totalAudioBytesReceived) + ")"} />
      <HudRow label="voice model"      value={t.voiceModel ?? "-"} />
      {/* Piece RT-Visual - realtime parallel visual-layer pipeline. */}
      <HudRow
        label="visual_layer"
        value={
          visualLayerStatus
            ? `${visualLayerStatus.status}${visualLayerStatus.detail ? " · " + visualLayerStatus.detail : ""}${visualLayerStatus.intent ? " (" + visualLayerStatus.intent + ")" : ""}${visualLayerStatus.latency_ms ? " " + visualLayerStatus.latency_ms + "ms" : ""}${visualLayerStatus.error ? " err=" + visualLayerStatus.error.slice(0, 40) : ""}`
            : "-"
        }
      />
      {/* Piece visual-model+activity - which smart model produced the
          latest visual + how long it took. Works on both paths. */}
      <HudRow
        label="visual model"
        value={visualMeta?.model ? `${visualMeta.model}${typeof visualMeta.latencyMs === "number" ? "  " + (visualMeta.latencyMs / 1000).toFixed(1) + "s" : ""}` : "-"}
      />
      <HudRow label="last close"       value={t.lastCloseCode !== null ? `${t.lastCloseCode} ${t.lastCloseReason || ""}`.trim() : "-"} />
      <HudRow label="last error"       value={t.lastError ?? "-"} />

      <div className="mt-2 pt-2 border-t border-sc-border">
        <div className="flex items-center justify-between mb-1">
          <span className="text-[10px] uppercase tracking-wide text-sc-dim">event log ({events.length})</span>
          <span className="text-[10px] text-sc-meta">retained after close</span>
        </div>
        <div
          ref={logScrollRef}
          // Bigger event-log scroll area in the wider rail; row layout
          // uses items-start + flex-1 break-all so the detail column
          // wraps within the rail width and never clips off the right.
          className="max-h-[55vh] overflow-y-auto rounded bg-black/40 px-2 py-1 text-[10px] leading-tight"
        >
          {events.length === 0 ? (
            <div className="text-sc-meta italic">no events yet - tap the circle</div>
          ) : (
            events.map((e, i) => (
              <div key={i} className="flex items-start gap-2 text-sc-muted">
                <span className="text-sc-meta tabular-nums w-12 text-right shrink-0">{e.t}ms</span>
                <span className="text-[#fde68a] w-28 shrink-0 break-all">{e.tag}</span>
                {e.detail ? <span className="text-sc-text-secondary flex-1 min-w-0 break-all">{e.detail}</span> : null}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  )
}

function HudRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 py-0.5">
      <span className="text-sc-dim">{label}</span>
      <span className="text-white text-right break-all tabular-nums">{value}</span>
    </div>
  )
}
