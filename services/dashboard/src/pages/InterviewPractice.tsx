/**
 * Interview Practice - the third Headhunter tab. A full mock-interview coach:
 *   - Feed a job description OR a title + interview TYPE + DIFFICULTY (dropdowns).
 *   - Generates role-specific questions across every interview type.
 *   - Answer by typing OR voice (browser speech-to-text), with read-aloud (TTS).
 *   - Speech-delivery analytics (filler words, pace, word count) + an answer timer.
 *   - Graded out of 5.0 with verdict, strengths, improvements, a model answer,
 *     and a natural FOLLOW-UP question to drill deeper.
 *   - STAR framework helper for behavioral questions.
 *   - A session report: overall + per-category scores and aggregated improvements.
 */
import { useEffect, useMemo, useRef, useState } from "react"
import { useMutation } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  Sparkles, Loader2, Mic, Square, Volume2, Check, RotateCcw, ChevronRight, Star, ArrowLeft,
  Send, Clock, Gauge, Lightbulb, ArrowRight, BarChart3,
} from "../components/lucide"

interface Q { id: string; question: string; category: string }
interface Grade { score: number; verdict: string; strengths: string[]; improvements: string[]; model_answer: string; followup: string }

const TYPES = [
  ["mixed", "Mixed"], ["behavioral", "Behavioral"], ["technical", "Technical"],
  ["system-design", "System Design"], ["situational", "Situational"],
  ["screening", "Phone Screen"], ["culture", "Culture Fit"],
] as const
const DIFFICULTIES = [["easy", "Easy"], ["medium", "Medium"], ["hard", "Hard"], ["expert", "Expert / Staff+"]] as const
const FILLERS = ["um", "uh", "er", "ah", "like", "you know", "basically", "actually", "literally", "kind of", "sort of", "i mean", "so", "right", "okay"]

/* eslint-disable @typescript-eslint/no-explicit-any */
const SpeechRec: any =
  (typeof window !== "undefined" && ((window as any).webkitSpeechRecognition || (window as any).SpeechRecognition)) || undefined

function scoreColor(s: number) { return s >= 4 ? "text-emerald-400" : s >= 2.5 ? "text-amber-400" : "text-red-400" }
function isBehavioral(cat: string) { return /behav|situational|culture/i.test(cat) }

/** Yoodli-style delivery metrics from the answer text (+ elapsed time if timed). */
function analyzeDelivery(text: string, elapsedSec: number) {
  const words = text.trim().split(/\s+/).filter(Boolean)
  const wc = words.length
  const hay = " " + text.toLowerCase().replace(/[.,!?;:]/g, " ") + " "
  let fillers = 0
  for (const f of FILLERS) {
    const re = new RegExp("\\s" + f.replace(/ /g, "\\s+") + "\\s", "g")
    fillers += (hay.match(re) || []).length
  }
  const estSec = elapsedSec > 0 ? elapsedSec : Math.round((wc / 150) * 60)
  const wpm = estSec > 0 ? Math.round((wc / estSec) * 60) : 0
  return { wc, fillers, estSec, wpm }
}
function fmtTime(s: number) { const m = Math.floor(s / 60); return `${m}:${String(s % 60).padStart(2, "0")}` }

export default function InterviewPractice() {
  const [phase, setPhase] = useState<"setup" | "practice" | "report">("setup")
  const [jobTitle, setJobTitle] = useState("")
  const [jobDescription, setJobDescription] = useState("")
  const [interviewType, setInterviewType] = useState<string>("mixed")
  const [difficulty, setDifficulty] = useState<string>("medium")
  const [count, setCount] = useState(6)
  const [questions, setQuestions] = useState<Q[]>([])
  const [idx, setIdx] = useState(0)
  const [answer, setAnswer] = useState("")
  const [grades, setGrades] = useState<Record<string, Grade>>({})
  const [showStar, setShowStar] = useState(false)
  const [listening, setListening] = useState(false)
  const recRef = useRef<any>(null)
  const baseAnswerRef = useRef("")

  // Answer timer - runs from when a question is shown until graded.
  const [elapsed, setElapsed] = useState(0)
  const [timing, setTiming] = useState(false)
  useEffect(() => {
    if (!timing) return
    const t = setInterval(() => setElapsed((e) => e + 1), 1000)
    return () => clearInterval(t)
  }, [timing])

  const gen = useMutation({
    mutationFn: () => apiFetch<{ questions: Q[] }>("/v1/interview/questions", {
      method: "POST", body: JSON.stringify({ jobDescription, jobTitle, interviewType, difficulty, count }),
    }),
    onSuccess: (d) => { setQuestions(d.questions); setIdx(0); setAnswer(""); setGrades({}); setElapsed(0); setTiming(true); setPhase("practice") },
  })

  const q = questions[idx]
  const grade = useMutation({
    mutationFn: () => apiFetch<Grade>("/v1/interview/grade", {
      method: "POST", body: JSON.stringify({ question: q.question, answer, role: jobTitle, category: q.category }),
    }),
    onSuccess: (g) => { setGrades((prev) => ({ ...prev, [q.id]: g })); setTiming(false) },
  })
  const currentGrade = q ? grades[q.id] : undefined
  const delivery = useMemo(() => analyzeDelivery(answer, currentGrade ? elapsed : 0), [answer, elapsed, currentGrade])

  const graded = Object.entries(grades)
  const avg = graded.length ? graded.reduce((s, [, g]) => s + g.score, 0) / graded.length : null

  function toggleMic() {
    if (!SpeechRec) return
    if (listening) { recRef.current?.stop(); return }
    const rec = new SpeechRec()
    rec.continuous = true; rec.interimResults = true; rec.lang = "en-US"
    baseAnswerRef.current = answer ? answer + " " : ""
    rec.onresult = (e: any) => {
      let t = ""
      for (let i = 0; i < e.results.length; i++) t += e.results[i][0].transcript
      setAnswer(baseAnswerRef.current + t)
    }
    rec.onend = () => setListening(false)
    rec.onerror = () => setListening(false)
    recRef.current = rec; rec.start(); setListening(true)
  }
  function readAloud(text: string) {
    try { window.speechSynthesis.cancel(); window.speechSynthesis.speak(new SpeechSynthesisUtterance(text)) } catch { /* ignore */ }
  }
  function goTo(n: number) {
    if (listening) recRef.current?.stop()
    setIdx(n); setAnswer(""); grade.reset(); setShowStar(false); setElapsed(0); setTiming(true)
  }
  // Turn the follow-up into a new question and practice it.
  function practiceFollowup(text: string) {
    const fq: Q = { id: `fu-${Date.now()}`, question: text, category: q.category }
    const next = [...questions.slice(0, idx + 1), fq, ...questions.slice(idx + 1)]
    setQuestions(next); goTo(idx + 1)
  }

  const canGenerate = useMemo(() => jobTitle.trim().length > 0 || jobDescription.trim().length > 30, [jobTitle, jobDescription])

  // ── Setup ──────────────────────────────────────────────────────────────────
  if (phase === "setup") {
    return (
      <div className="rounded-xl border border-sc-border bg-sc-bg-raised p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Sparkles size={16} className="text-sc-accent" />
          <h2 className="text-sm font-semibold text-sc-text-bright">Interview practice</h2>
        </div>
        <p className="text-xs text-sc-dim leading-relaxed">Paste a job description or give a title, pick the interview type + difficulty, and get realistic questions. Answer by typing or voice, get graded out of 5 with delivery analytics and a follow-up.</p>
        <div className="grid sm:grid-cols-3 gap-3">
          <label className="text-xs text-sc-dim sm:col-span-1">Job title / role
            <input value={jobTitle} onChange={(e) => setJobTitle(e.target.value)} placeholder="Senior AI Engineer"
              className="mt-1 w-full text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1.5 text-sc-text" />
          </label>
          <label className="text-xs text-sc-dim">Interview type
            <select value={interviewType} onChange={(e) => setInterviewType(e.target.value)}
              className="mt-1 w-full text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1.5 text-sc-text">
              {TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
          <label className="text-xs text-sc-dim">Difficulty
            <select value={difficulty} onChange={(e) => setDifficulty(e.target.value)}
              className="mt-1 w-full text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1.5 text-sc-text">
              {DIFFICULTIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </label>
        </div>
        <label className="text-xs text-sc-dim block">Job description (optional, sharpens the questions)
          <textarea value={jobDescription} onChange={(e) => setJobDescription(e.target.value)} rows={4}
            placeholder="Paste the full job posting here…"
            className="mt-1 w-full text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-2 text-sc-text resize-y" />
        </label>
        <div className="flex items-center gap-3">
          <label className="text-xs text-sc-dim flex items-center gap-2">Questions
            <input type="number" min={1} max={12} value={count} onChange={(e) => setCount(Math.min(12, Math.max(1, Number(e.target.value) || 6)))}
              className="w-16 text-sm bg-sc-bg border border-sc-border rounded-lg px-2 py-1.5 text-sc-text" />
          </label>
          <button onClick={() => canGenerate && gen.mutate()} disabled={!canGenerate || gen.isPending}
            className="ml-auto px-4 py-2 rounded-lg bg-sc-accent text-white text-sm font-medium hover:brightness-110 disabled:opacity-50 inline-flex items-center gap-2">
            {gen.isPending ? <Loader2 size={15} className="animate-spin" /> : <Sparkles size={15} />} Start mock interview
          </button>
        </div>
        {gen.isError && <div className="text-xs text-sc-error">{(gen.error as Error)?.message ?? "Failed to generate."}</div>}
      </div>
    )
  }

  // ── Report ─────────────────────────────────────────────────────────────────
  if (phase === "report") {
    const byCat: Record<string, number[]> = {}
    const allImprovements: string[] = []
    for (const [qid, g] of graded) {
      const cat = questions.find((x) => x.id === qid)?.category ?? "other"
      ;(byCat[cat] ??= []).push(g.score)
      allImprovements.push(...g.improvements)
    }
    const sorted = graded.map(([qid, g]) => ({ q: questions.find((x) => x.id === qid), g })).sort((a, b) => a.g.score - b.g.score)
    return (
      <div className="space-y-4">
        <div className="rounded-xl border border-sc-border bg-sc-bg-raised p-4 space-y-3">
          <div className="flex items-center gap-2"><BarChart3 size={16} className="text-sc-accent" /><h2 className="text-sm font-semibold text-sc-text-bright">Session report</h2>
            <button onClick={() => setPhase("setup")} className="ml-auto text-xs text-sc-muted hover:text-sc-text inline-flex items-center gap-1"><RotateCcw size={13} /> New session</button>
          </div>
          <div className="flex items-center gap-3">
            <div className={`text-4xl font-bold tabular-nums ${scoreColor(avg ?? 0)}`}>{(avg ?? 0).toFixed(1)}<span className="text-xl text-sc-dim">/5</span></div>
            <div className="text-xs text-sc-muted">Overall across {graded.length} answer{graded.length === 1 ? "" : "s"}</div>
          </div>
          <div className="space-y-1">
            {Object.entries(byCat).map(([cat, scores]) => {
              const a = scores.reduce((s, n) => s + n, 0) / scores.length
              return (
                <div key={cat} className="flex items-center gap-2">
                  <span className="text-xs text-sc-muted w-28 shrink-0 capitalize">{cat.replace("-", " ")}</span>
                  <div className="flex-1 h-2 rounded-full bg-sc-bg overflow-hidden"><div className={`h-full ${a >= 4 ? "bg-emerald-500" : a >= 2.5 ? "bg-amber-500" : "bg-red-500"}`} style={{ width: `${(a / 5) * 100}%` }} /></div>
                  <span className={`text-xs font-medium tabular-nums ${scoreColor(a)}`}>{a.toFixed(1)}</span>
                </div>
              )
            })}
          </div>
          {allImprovements.length > 0 && (
            <div>
              <div className="text-[10px] uppercase tracking-wide text-amber-400 mb-1">Top things to work on</div>
              <ul className="text-xs text-sc-text space-y-0.5 list-disc pl-4">{[...new Set(allImprovements)].slice(0, 6).map((s, i) => <li key={i}>{s}</li>)}</ul>
            </div>
          )}
        </div>
        {sorted.map(({ q: qq, g }) => qq && (
          <div key={qq.id} className="rounded-lg border border-sc-border bg-sc-surface p-3 flex items-start gap-3">
            <span className={`text-lg font-bold tabular-nums shrink-0 ${scoreColor(g.score)}`}>{g.score.toFixed(1)}</span>
            <div className="min-w-0"><div className="text-xs text-sc-text truncate">{qq.question}</div><div className="text-[11px] text-sc-muted">{g.verdict}</div></div>
          </div>
        ))}
      </div>
    )
  }

  // ── Practice ───────────────────────────────────────────────────────────────
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 flex-wrap">
        <button onClick={() => setPhase("setup")} className="text-xs text-sc-muted hover:text-sc-text inline-flex items-center gap-1"><ArrowLeft size={13} /> New set</button>
        <span className="inline-flex items-center gap-1 text-xs text-sc-muted"><Clock size={12} /> {fmtTime(elapsed)}</span>
        <span className="text-xs text-sc-dim ml-auto">Question {idx + 1} / {questions.length}</span>
        {avg !== null && <span className={`text-xs font-semibold ${scoreColor(avg)}`}>Avg {avg.toFixed(1)}/5</span>}
        {graded.length > 0 && <button onClick={() => setPhase("report")} className="text-xs text-sc-accent hover:underline inline-flex items-center gap-1"><BarChart3 size={12} /> Report</button>}
      </div>

      {q && (
        <div className="rounded-xl border border-sc-border bg-sc-surface p-4 space-y-3">
          <div className="flex items-start gap-2">
            <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-sc-accent/15 text-sc-accent shrink-0 mt-0.5">{q.category}</span>
            <p className="text-sm text-sc-text-bright flex-1 font-medium">{q.question}</p>
            <button onClick={() => readAloud(q.question)} title="Read aloud" className="p-1 text-sc-muted hover:text-sc-text shrink-0"><Volume2 size={15} /></button>
          </div>

          {isBehavioral(q.category) && (
            <div>
              <button onClick={() => setShowStar((s) => !s)} className="text-[11px] text-sc-accent inline-flex items-center gap-1"><Lightbulb size={12} /> {showStar ? "Hide" : "Use the"} STAR framework</button>
              {showStar && (
                <div className="mt-1 text-[11px] text-sc-muted bg-sc-bg rounded-lg p-2 leading-relaxed">
                  <b className="text-sc-text">S</b>ituation - set the context · <b className="text-sc-text">T</b>ask - your responsibility · <b className="text-sc-text">A</b>ction - what you specifically did · <b className="text-sc-text">R</b>esult - the outcome, with numbers.
                </div>
              )}
            </div>
          )}

          <div className="relative">
            <textarea value={answer} onChange={(e) => setAnswer(e.target.value)} rows={5}
              placeholder="Type your answer, or use the mic to answer out loud…"
              className="w-full text-sm bg-sc-bg border border-sc-border rounded-lg px-3 py-2 text-sc-text resize-y focus:outline-none focus:border-sc-accent/50" />
            {SpeechRec && (
              <button onClick={toggleMic} title={listening ? "Stop" : "Answer by voice"}
                className={`absolute bottom-2 right-2 w-9 h-9 rounded-full flex items-center justify-center transition-colors ${listening ? "bg-red-500 text-white animate-pulse" : "bg-sc-elevated text-sc-muted hover:text-sc-text"}`}>
                {listening ? <Square size={14} /> : <Mic size={16} />}
              </button>
            )}
          </div>

          {/* Delivery analytics */}
          {answer.trim() && (
            <div className="flex items-center gap-3 text-[11px] text-sc-muted flex-wrap">
              <span className="inline-flex items-center gap-1">{delivery.wc} words</span>
              <span className="inline-flex items-center gap-1"><Clock size={11} /> ~{fmtTime(delivery.estSec)}</span>
              <span className="inline-flex items-center gap-1"><Gauge size={11} /> {delivery.wpm} wpm{delivery.wpm > 170 ? " (a bit fast)" : delivery.wpm > 0 && delivery.wpm < 110 ? " (a bit slow)" : ""}</span>
              <span className={`inline-flex items-center gap-1 ${delivery.fillers > 3 ? "text-amber-400" : ""}`}>{delivery.fillers} filler word{delivery.fillers === 1 ? "" : "s"}</span>
            </div>
          )}

          <div className="flex items-center gap-2">
            <button onClick={() => answer.trim() && grade.mutate()} disabled={!answer.trim() || grade.isPending}
              className="px-4 py-2 rounded-lg bg-sc-accent text-white text-sm font-medium hover:brightness-110 disabled:opacity-50 inline-flex items-center gap-2">
              {grade.isPending ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />} Grade my answer
            </button>
            {currentGrade && <button onClick={() => { setAnswer(""); grade.reset(); setElapsed(0); setTiming(true) }} className="text-xs text-sc-muted hover:text-sc-text inline-flex items-center gap-1"><RotateCcw size={13} /> Retry</button>}
            {idx < questions.length - 1 && <button onClick={() => goTo(idx + 1)} className="ml-auto text-sm text-sc-text hover:text-sc-accent inline-flex items-center gap-1">Next <ChevronRight size={15} /></button>}
            {idx === questions.length - 1 && graded.length > 0 && <button onClick={() => setPhase("report")} className="ml-auto text-sm text-sc-accent hover:underline inline-flex items-center gap-1">Finish <BarChart3 size={14} /></button>}
          </div>
          {grade.isError && <div className="text-xs text-sc-error">{(grade.error as Error)?.message ?? "Grading failed."}</div>}
        </div>
      )}

      {/* Grade result */}
      {currentGrade && (
        <div className="rounded-xl border border-sc-border bg-sc-bg-raised p-4 space-y-3">
          <div className="flex items-center gap-3">
            <div className={`text-3xl font-bold tabular-nums ${scoreColor(currentGrade.score)}`}>{currentGrade.score.toFixed(1)}<span className="text-lg text-sc-dim">/5</span></div>
            <div className="flex gap-0.5">{[1, 2, 3, 4, 5].map((n) => <Star key={n} size={16} className={n <= Math.round(currentGrade.score) ? scoreColor(currentGrade.score) : "text-sc-border-strong"} />)}</div>
            <p className="text-sm text-sc-muted flex-1">{currentGrade.verdict}</p>
          </div>
          {currentGrade.strengths.length > 0 && <div><div className="text-[10px] uppercase tracking-wide text-emerald-400 mb-1">What worked</div><ul className="text-xs text-sc-text space-y-0.5 list-disc pl-4">{currentGrade.strengths.map((s, i) => <li key={i}>{s}</li>)}</ul></div>}
          {currentGrade.improvements.length > 0 && <div><div className="text-[10px] uppercase tracking-wide text-amber-400 mb-1">Improve</div><ul className="text-xs text-sc-text space-y-0.5 list-disc pl-4">{currentGrade.improvements.map((s, i) => <li key={i}>{s}</li>)}</ul></div>}
          {currentGrade.model_answer && <div><div className="text-[10px] uppercase tracking-wide text-sc-accent mb-1 inline-flex items-center gap-1"><Check size={11} /> Strong example answer</div><p className="text-xs text-sc-muted leading-relaxed bg-sc-bg rounded-lg p-2">{currentGrade.model_answer}</p></div>}
          {currentGrade.followup && (
            <div className="flex items-start gap-2 border-t border-sc-border pt-2">
              <div className="min-w-0 flex-1"><div className="text-[10px] uppercase tracking-wide text-sc-dim mb-0.5">Likely follow-up</div><p className="text-xs text-sc-text">{currentGrade.followup}</p></div>
              <button onClick={() => practiceFollowup(currentGrade.followup)} className="text-xs text-sc-accent hover:underline inline-flex items-center gap-1 shrink-0 mt-0.5">Practice it <ArrowRight size={12} /></button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
