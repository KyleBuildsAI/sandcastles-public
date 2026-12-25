/**
 * MeetingRecorder - record-pause-stop UI + manual transcript editor.
 *
 * Recording uses MediaRecorder (audio/webm). Audio bytes are POSTed
 * to /v1/artifacts/:id/audio when the user hits "Save recording" -
 * this requires the artifact to already be saved to a project (the
 * server stores audio under canvas/meetings/audio/). Until then, the
 * user can still edit the transcript / notes / summary fields and
 * autosave just persists structured_data.
 *
 * Generate Notes / Summary / Action Items: posts the current
 * transcript to /v1/chat with a short instruction prompt, writes the
 * assistant reply into the matching field of structured_data.
 *
 * Transcription stub: clicking "Auto-transcribe" hits the adapter,
 * which (in this build) returns "not configured" with a hint. We
 * surface the hint inline rather than fake a result.
 */
import { useEffect, useRef, useState, useCallback } from "react"
import {
  Mic, Pause, Play, Square, Save, Sparkles, Upload, Download, AlertCircle,
} from "../../components/lucide"
import { apiFetch } from "../../lib/api"
import { useArtifactAutosave } from "./useArtifactAutosave"
import { SaveBadge } from "./SaveBadge"
import type { Artifact } from "../CanvasSidePanel"

interface MeetingData {
  transcript: string
  notes: string
  summary: string
  action_items: string[]
  duration_s: number
  audio_path?: string
  audio_mime?: string
  recorded_at?: string
}

function readMeeting(art: Artifact): MeetingData {
  const sd = (art.structured_data ?? {}) as Partial<MeetingData>
  return {
    transcript: typeof sd.transcript === "string" ? sd.transcript : "",
    notes: typeof sd.notes === "string" ? sd.notes : "",
    summary: typeof sd.summary === "string" ? sd.summary : "",
    action_items: Array.isArray(sd.action_items) ? sd.action_items.map(String) : [],
    duration_s: typeof sd.duration_s === "number" ? sd.duration_s : 0,
    audio_path: typeof sd.audio_path === "string" ? sd.audio_path : undefined,
    audio_mime: typeof sd.audio_mime === "string" ? sd.audio_mime : undefined,
    recorded_at: typeof sd.recorded_at === "string" ? sd.recorded_at : undefined,
  }
}

type RecState = "idle" | "recording" | "paused" | "stopped"

export function MeetingRecorder({ artifact }: { artifact: Artifact }) {
  const [data, setData] = useState<MeetingData>(readMeeting(artifact))
  const [title, setTitle] = useState(artifact.title)
  const [recState, setRecState] = useState<RecState>("idle")
  const [elapsed, setElapsed] = useState(0)
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null)
  const [audioUrl, setAudioUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [aiBusy, setAiBusy] = useState<null | "notes" | "summary" | "actions" | "transcribe">(null)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const chunksRef = useRef<BlobPart[]>([])
  const startedAtRef = useRef<number>(0)
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const { status, lastSavedAt, errorMsg, markDirty, saveNow } = useArtifactAutosave(artifact.id)

  useEffect(() => {
    setData(readMeeting(artifact))
    setTitle(artifact.title)
    setRecState("idle"); setElapsed(0)
    setAudioBlob(null); setAudioUrl(null); setError(null)
  }, [artifact.id])

  useEffect(() => () => {
    if (tickRef.current) clearInterval(tickRef.current)
    if (recorderRef.current && recorderRef.current.state !== "inactive") {
      try { recorderRef.current.stop() } catch { /* */ }
    }
    if (audioUrl) URL.revokeObjectURL(audioUrl)
  }, [audioUrl])

  const updateField = useCallback((patch: Partial<MeetingData>) => {
    setData((prev) => {
      const next = { ...prev, ...patch }
      markDirty({ structured_data: next })
      return next
    })
  }, [markDirty])

  const onTitleChange = (v: string) => { setTitle(v); markDirty({ title: v }) }

  const startTick = (resumeAt: number) => {
    startedAtRef.current = Date.now() - resumeAt * 1000
    tickRef.current = setInterval(() => setElapsed(Math.round((Date.now() - startedAtRef.current) / 1000)), 250)
  }
  const stopTick = () => { if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null } }

  const startRecording = async () => {
    setError(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      const mr = new MediaRecorder(stream, { mimeType: pickAudioMime() })
      chunksRef.current = []
      mr.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data) }
      mr.onstop = () => {
        const blob = new Blob(chunksRef.current, { type: mr.mimeType || "audio/webm" })
        if (audioUrl) URL.revokeObjectURL(audioUrl)
        const url = URL.createObjectURL(blob)
        setAudioBlob(blob); setAudioUrl(url)
        stream.getTracks().forEach((t) => t.stop())
      }
      mr.start(1000)
      recorderRef.current = mr
      setRecState("recording")
      startTick(0)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Microphone access denied")
    }
  }

  const pauseRecording = () => {
    const mr = recorderRef.current
    if (!mr) return
    mr.pause(); setRecState("paused"); stopTick()
  }
  const resumeRecording = () => {
    const mr = recorderRef.current
    if (!mr) return
    mr.resume(); setRecState("recording"); startTick(elapsed)
  }
  const stopRecording = () => {
    const mr = recorderRef.current
    if (!mr) return
    if (mr.state !== "inactive") mr.stop()
    setRecState("stopped")
    stopTick()
    updateField({ duration_s: elapsed, recorded_at: new Date().toISOString() })
  }

  const uploadAudio = async () => {
    if (!audioBlob) return
    if (!artifact.project_id) {
      setError("Save the meeting to a project before uploading audio (use the Save to Project button in the Canvas header).")
      return
    }
    try {
      setError(null)
      const buf = await audioBlob.arrayBuffer()
      const r = await fetch(`/v1/artifacts/${artifact.id}/audio`, {
        method: "POST",
        headers: { "Content-Type": audioBlob.type || "audio/webm" },
        body: buf,
        credentials: "include",
      })
      if (!r.ok) throw new Error(`Upload failed: ${r.status} ${await r.text()}`)
      const out = await r.json() as { file_path: string; size: number }
      updateField({ audio_path: out.file_path, audio_mime: audioBlob.type })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const generate = async (kind: "notes" | "summary" | "actions") => {
    if (!data.transcript.trim()) { setError("Add a transcript first."); return }
    setAiBusy(kind); setError(null)
    const promptByKind = {
      notes:    "Read this meeting transcript and produce concise meeting notes (3-8 bullets, key decisions and discussion points). Output plain text only, no preamble.",
      summary:  "Read this meeting transcript and write a 2-4 sentence summary. Plain prose, no bullet points, no preamble.",
      actions:  "Read this meeting transcript and extract action items as a JSON array of strings. Each string is one specific action. Output ONLY the JSON array, no fences, no commentary.",
    } as const
    try {
      const reply = await apiFetch<{ message: string }>("/v1/chat", {
        method: "POST",
        body: JSON.stringify({
          message: `${promptByKind[kind]}\n\n=== TRANSCRIPT ===\n${data.transcript}`,
          assistant: "claude-default",
        }),
      })
      const text = (reply.message ?? "").trim()
      if (kind === "notes") updateField({ notes: text })
      else if (kind === "summary") updateField({ summary: text })
      else {
        let items: string[] = []
        try {
          const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")
          const parsed = JSON.parse(cleaned)
          if (Array.isArray(parsed)) items = parsed.map(String)
        } catch {
          items = text.split(/\n+/).map((s) => s.replace(/^[-*\d.\s]+/, "").trim()).filter(Boolean)
        }
        updateField({ action_items: items })
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setAiBusy(null)
    }
  }

  const tryTranscribe = async () => {
    setAiBusy("transcribe"); setError(null)
    try {
      // The API's adapter currently returns "not configured" - we
      // surface that hint clearly rather than retry.
      const r: { error?: string; hint?: string; text?: string } = await apiFetch<{ error?: string; hint?: string; text?: string }>("/v1/transcribe", {
        method: "POST",
        body: JSON.stringify({ artifact_id: artifact.id }),
      }).catch((err) => ({ error: err instanceof Error ? err.message : String(err) }))
      if (r.text) updateField({ transcript: r.text })
      else if (r.error) setError(`${r.error}${r.hint ? ` - ${r.hint}` : ""}`)
    } finally {
      setAiBusy(null)
    }
  }

  return (
    <div className="flex flex-col h-full bg-sc-bg overflow-y-auto">
      <div className="shrink-0 flex items-center gap-2 px-3 py-2 border-b border-sc-border bg-sc-surface/40">
        <input
          value={title}
          onChange={(e) => onTitleChange(e.target.value)}
          placeholder="Untitled Meeting"
          className="flex-1 bg-transparent border-none outline-none text-base font-semibold text-sc-text"
        />
        <SaveBadge status={status} lastSavedAt={lastSavedAt} errorMsg={errorMsg} />
        <button onClick={saveNow} className="text-[10px] px-2 py-1 rounded bg-sc-elevated text-sc-text hover:bg-sc-surface inline-flex items-center gap-1"><Save size={11} /> Save</button>
      </div>

      {error && (
        <div className="mx-4 mt-3 px-3 py-2 rounded bg-red-500/10 border border-red-500/30 text-red-300 text-xs flex items-start gap-2">
          <AlertCircle size={14} className="shrink-0 mt-0.5" />
          <span className="whitespace-pre-wrap">{error}</span>
        </div>
      )}

      {/* Recorder controls */}
      <div className="px-4 pt-4 pb-2">
        <div className="rounded-xl border border-sc-border bg-sc-surface/40 p-4 flex items-center gap-3">
          {recState === "idle" || recState === "stopped" ? (
            <button
              onClick={startRecording}
              className="px-4 py-2 rounded-full bg-red-600 hover:bg-red-500 text-white text-sm font-medium inline-flex items-center gap-2"
            ><Mic size={14} /> {recState === "stopped" ? "Record again" : "Record"}</button>
          ) : recState === "recording" ? (
            <>
              <button onClick={pauseRecording} className="px-3 py-2 rounded-full bg-sc-elevated text-sc-text hover:bg-sc-surface text-sm inline-flex items-center gap-1"><Pause size={14} /> Pause</button>
              <button onClick={stopRecording} className="px-3 py-2 rounded-full bg-sc-border-strong text-white hover:bg-sc-meta text-sm inline-flex items-center gap-1"><Square size={14} /> Stop</button>
            </>
          ) : (
            <>
              <button onClick={resumeRecording} className="px-3 py-2 rounded-full bg-emerald-600 hover:bg-emerald-500 text-white text-sm inline-flex items-center gap-1"><Play size={14} /> Resume</button>
              <button onClick={stopRecording} className="px-3 py-2 rounded-full bg-sc-border-strong text-white hover:bg-sc-meta text-sm inline-flex items-center gap-1"><Square size={14} /> Stop</button>
            </>
          )}
          <span className={`text-sm font-mono ${recState === "recording" ? "text-red-400" : "text-sc-muted"}`}>
            {formatDuration(recState === "idle" ? 0 : elapsed)}
          </span>
          {recState === "recording" && (
            <span className="ml-auto inline-flex items-center gap-1 text-[10px] text-red-400">
              <span className="w-2 h-2 rounded-full bg-red-500 animate-pulse" /> recording
            </span>
          )}
        </div>

        {audioUrl && (
          <div className="mt-3 flex items-center gap-2">
            <audio src={audioUrl} controls className="flex-1 h-8" />
            <a href={audioUrl} download={`meeting-${Date.now()}.webm`} className="p-2 rounded text-sc-muted hover:text-sc-text" title="Download recording"><Download size={14} /></a>
            <button
              onClick={uploadAudio}
              disabled={!audioBlob || !artifact.project_id}
              className="px-3 py-1.5 rounded text-xs bg-sc-elevated text-sc-text hover:bg-sc-surface disabled:opacity-40 inline-flex items-center gap-1"
              title={artifact.project_id ? "Upload to project canvas/meetings/audio/" : "Save to a project first to upload audio"}
            ><Upload size={12} /> Upload</button>
          </div>
        )}
        {data.audio_path && (
          <div className="mt-2 text-[10px] text-emerald-400">
            Saved: {data.audio_path}
          </div>
        )}
      </div>

      {/* AI helpers */}
      <div className="px-4 pb-2 flex flex-wrap gap-2">
        <button onClick={tryTranscribe} disabled={aiBusy !== null}
          className="px-2.5 py-1.5 rounded text-[11px] bg-sc-elevated text-sc-text hover:bg-sc-surface inline-flex items-center gap-1 disabled:opacity-50">
          <Sparkles size={11} /> Auto-transcribe
        </button>
        <button onClick={() => generate("notes")} disabled={aiBusy !== null}
          className="px-2.5 py-1.5 rounded text-[11px] bg-sc-elevated text-sc-text hover:bg-sc-surface inline-flex items-center gap-1 disabled:opacity-50">
          <Sparkles size={11} /> {aiBusy === "notes" ? "Generating…" : "Generate notes"}
        </button>
        <button onClick={() => generate("summary")} disabled={aiBusy !== null}
          className="px-2.5 py-1.5 rounded text-[11px] bg-sc-elevated text-sc-text hover:bg-sc-surface inline-flex items-center gap-1 disabled:opacity-50">
          <Sparkles size={11} /> {aiBusy === "summary" ? "Generating…" : "Generate summary"}
        </button>
        <button onClick={() => generate("actions")} disabled={aiBusy !== null}
          className="px-2.5 py-1.5 rounded text-[11px] bg-sc-elevated text-sc-text hover:bg-sc-surface inline-flex items-center gap-1 disabled:opacity-50">
          <Sparkles size={11} /> {aiBusy === "actions" ? "Generating…" : "Action items"}
        </button>
      </div>

      {/* Editable fields */}
      <div className="px-4 pb-6 space-y-3">
        <Field
          label="Transcript"
          value={data.transcript}
          onChange={(v) => updateField({ transcript: v })}
          placeholder="Paste the meeting transcript here, or use Auto-transcribe…"
          rows={8}
        />
        <Field
          label="Notes"
          value={data.notes}
          onChange={(v) => updateField({ notes: v })}
          placeholder="Meeting notes…"
          rows={5}
        />
        <Field
          label="Summary"
          value={data.summary}
          onChange={(v) => updateField({ summary: v })}
          placeholder="Brief summary…"
          rows={3}
        />
        <ActionItems
          items={data.action_items}
          onChange={(items) => updateField({ action_items: items })}
        />
      </div>
    </div>
  )
}

function Field({ label, value, onChange, placeholder, rows }: {
  label: string; value: string; onChange: (v: string) => void; placeholder?: string; rows?: number
}) {
  return (
    <div>
      <label className="text-[10px] uppercase tracking-wide text-sc-dim">{label}</label>
      <textarea
        value={value} onChange={(e) => onChange(e.target.value)}
        rows={rows ?? 4} placeholder={placeholder}
        className="mt-1 w-full bg-sc-surface border border-sc-border rounded px-2.5 py-1.5 text-xs text-sc-text resize-y"
      />
    </div>
  )
}

function ActionItems({ items, onChange }: { items: string[]; onChange: (next: string[]) => void }) {
  const [draft, setDraft] = useState("")
  return (
    <div>
      <label className="text-[10px] uppercase tracking-wide text-sc-dim">Action items</label>
      <ul className="mt-1 space-y-1">
        {items.map((it, i) => (
          <li key={i} className="flex items-center gap-2">
            <input
              value={it}
              onChange={(e) => { const next = [...items]; next[i] = e.target.value; onChange(next) }}
              className="flex-1 bg-sc-surface border border-sc-border rounded px-2 py-1 text-xs text-sc-text"
            />
            <button onClick={() => onChange(items.filter((_, j) => j !== i))} className="text-sc-dim hover:text-red-400 text-[10px]">×</button>
          </li>
        ))}
      </ul>
      <div className="mt-1 flex items-center gap-2">
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && draft.trim()) { onChange([...items, draft.trim()]); setDraft("") } }}
          placeholder="Add action item…"
          className="flex-1 bg-sc-surface border border-sc-border rounded px-2 py-1 text-xs text-sc-text"
        />
        <button
          onClick={() => { if (draft.trim()) { onChange([...items, draft.trim()]); setDraft("") } }}
          className="px-2 py-1 rounded text-[10px] bg-sc-elevated text-sc-text hover:bg-sc-surface"
        >Add</button>
      </div>
    </div>
  )
}

function pickAudioMime(): string {
  const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"]
  for (const m of candidates) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported?.(m)) return m
  }
  return ""
}

function formatDuration(s: number): string {
  const m = Math.floor(s / 60), sec = s % 60
  return `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
}
