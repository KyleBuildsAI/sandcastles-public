/**
 * AutofillMemory - manages the smart, self-learning store behind the computer-use
 * form filler. Shows every known field -> value the agent will autofill, lets you
 * add/delete them, thumbs-down a wrong fill with a comment (which the backend
 * learns from and rewrites the agent's rulebook), and shows that evolving rulebook.
 */
import { useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import { Database, ThumbsDown, Trash2, Plus, Loader2, Check, Sparkles, ChevronDown, ChevronRight } from "./lucide"

interface Fill { id: string; field_label: string; value: string; source: string; use_count: number }

export default function AutofillMemory() {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const { data } = useQuery({
    queryKey: ["autofill-memory"],
    queryFn: () => apiFetch<{ fills: Fill[]; policy: string }>("/v1/autofill/memory"),
    enabled: open,
  })
  const [label, setLabel] = useState("")
  const [value, setValue] = useState("")
  const [feedbackFor, setFeedbackFor] = useState<Fill | null>(null)

  const add = useMutation({
    mutationFn: () => apiFetch("/v1/autofill/memory", { method: "POST", body: JSON.stringify({ label: label.trim(), value: value.trim() }) }),
    onSuccess: () => { setLabel(""); setValue(""); qc.invalidateQueries({ queryKey: ["autofill-memory"] }) },
  })
  const del = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/autofill/memory/${id}`, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["autofill-memory"] }),
  })

  const fills = data?.fills ?? []

  return (
    <div className="rounded-xl border border-sc-border bg-sc-bg-raised">
      <button onClick={() => setOpen((o) => !o)} className="w-full flex items-center gap-2 px-4 py-3 text-left">
        <Database size={16} className="text-sc-accent" />
        <span className="text-sm font-semibold text-sc-text-bright flex-1">Autofill memory</span>
        <span className="text-xs text-sc-dim">{fills.length ? `${fills.length} known` : "smart form filler"}</span>
        {open ? <ChevronDown size={16} className="text-sc-muted" /> : <ChevronRight size={16} className="text-sc-muted" />}
      </button>

      {open && (
        <div className="px-4 pb-4 space-y-3">
          <p className="text-xs text-sc-dim leading-relaxed">
            The agent only autofills values it knows from here, so it never guesses. New fills you enter are saved automatically; thumbs-down a wrong one to teach it.
          </p>

          {/* Add a fill */}
          <div className="flex gap-2">
            <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Field (e.g. Years of Python)"
              className="flex-1 min-w-0 text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1.5 text-sc-text" />
            <input value={value} onChange={(e) => setValue(e.target.value)} placeholder="Value"
              className="flex-1 min-w-0 text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1.5 text-sc-text" />
            <button onClick={() => label.trim() && value.trim() && add.mutate()} disabled={add.isPending || !label.trim() || !value.trim()}
              className="px-3 rounded-lg bg-sc-accent text-white text-sm disabled:opacity-50 inline-flex items-center gap-1 shrink-0">
              {add.isPending ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
            </button>
          </div>

          {/* Known fills */}
          <div className="rounded-lg border border-sc-border divide-y divide-sc-border/50 max-h-72 overflow-y-auto">
            {fills.length === 0 && <div className="p-3 text-xs text-sc-dim">Nothing learned yet. Add a fill above, or let the agent save them as you apply.</div>}
            {fills.map((f) => (
              <div key={f.id}>
                <div className="flex items-center gap-2 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-sm text-sc-text truncate">{f.field_label}</div>
                    <div className="text-xs text-sc-muted truncate">{f.value}</div>
                  </div>
                  {f.source === "correction" && <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 shrink-0">learned</span>}
                  <span className="text-[10px] text-sc-dim tabular-nums shrink-0" title="times used">{f.use_count}×</span>
                  <button onClick={() => setFeedbackFor(feedbackFor?.id === f.id ? null : f)} title="This fill is wrong"
                    className="p-1 text-sc-muted hover:text-amber-400 shrink-0"><ThumbsDown size={13} /></button>
                  <button onClick={() => del.mutate(f.id)} title="Forget this fill"
                    className="p-1 text-sc-muted hover:text-red-400 shrink-0"><Trash2 size={13} /></button>
                </div>
                {feedbackFor?.id === f.id && <FeedbackForm fill={f} onDone={() => { setFeedbackFor(null); qc.invalidateQueries({ queryKey: ["autofill-memory"] }) }} />}
              </div>
            ))}
          </div>

          {/* The self-written rulebook */}
          {data?.policy && (
            <div className="rounded-lg border border-sc-border bg-sc-bg p-3">
              <div className="flex items-center gap-1.5 text-xs font-medium text-sc-accent mb-1"><Sparkles size={12} /> Learned rules (auto-written from your feedback)</div>
              <pre className="text-[11px] text-sc-muted whitespace-pre-wrap leading-snug font-sans">{data.policy}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function FeedbackForm({ fill, onDone }: { fill: Fill; onDone: () => void }) {
  const [correct, setCorrect] = useState("")
  const [comment, setComment] = useState("")
  const [done, setDone] = useState(false)
  const submit = useMutation({
    mutationFn: () => apiFetch<{ policy: string }>("/v1/autofill/feedback", {
      method: "POST",
      body: JSON.stringify({ label: fill.field_label, wrongValue: fill.value, correctValue: correct.trim() || undefined, comment: comment.trim() || undefined }),
    }),
    onSuccess: () => { setDone(true); setTimeout(onDone, 1200) },
  })
  if (done) return <div className="px-3 py-2 text-xs text-emerald-400 inline-flex items-center gap-1"><Check size={12} /> Learned - the agent's rules were updated.</div>
  return (
    <div className="px-3 pb-2 pt-1 space-y-1.5 bg-sc-bg/50">
      <input value={correct} onChange={(e) => setCorrect(e.target.value)} placeholder="Correct value (optional)"
        className="w-full text-xs bg-sc-bg border border-sc-border rounded px-2 py-1.5 text-sc-text" />
      <textarea value={comment} onChange={(e) => setComment(e.target.value)} rows={2} placeholder="What did the autofill get wrong here?"
        className="w-full text-xs bg-sc-bg border border-sc-border rounded px-2 py-1.5 text-sc-text resize-y" />
      <div className="flex justify-end gap-2">
        <button onClick={onDone} className="text-xs text-sc-muted hover:text-sc-text px-2 py-1">Cancel</button>
        <button onClick={() => (correct.trim() || comment.trim()) && submit.mutate()} disabled={submit.isPending || (!correct.trim() && !comment.trim())}
          className="text-xs px-3 py-1 rounded bg-sc-accent text-white disabled:opacity-50 inline-flex items-center gap-1">
          {submit.isPending ? <Loader2 size={12} className="animate-spin" /> : <ThumbsDown size={12} />} Teach it
        </button>
      </div>
    </div>
  )
}
