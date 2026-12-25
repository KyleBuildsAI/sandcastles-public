/**
 * /routing - Smart Routing.
 *
 * SandCastles has many AI models. Routing rules automatically pick the right
 * one for each job (cheap+fast for easy work, powerful for hard work, local for
 * private work). This page explains that in plain English, shows each rule as a
 * readable sentence with an icon, and lets you create rules by just describing
 * what you want - the AI writes the rule for you.
 */
import { useState } from "react"
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query"
import { apiFetch } from "../lib/api"
import {
  X, Route, Info, ChevronDown, ChevronRight, Wand2, Loader2, Sparkles,
  Brain, Zap, Home, Scale, Target, Gauge, Trash2,
} from "../components/lucide"
import ConfirmDialog from "../components/ConfirmDialog"

interface Rule {
  id: string; name: string; description: string | null; priority: number
  condition: Record<string, unknown>; action: Record<string, unknown>; enabled: boolean
}
interface Draft { name: string; description: string; priority: number; condition: Record<string, unknown>; action: Record<string, unknown> }

// ── Plain-English translation of the routing DSL ────────────────────────────
function describeCondition(c: Record<string, unknown>): string {
  const parts: string[] = []
  if (c.always === true) return "Always"
  if (typeof c.context === "string") {
    const ctx: Record<string, string> = {
      orchestrator: "planning a multi-step task", summarization: "summarizing a conversation",
      "meta-harness-recs": "writing self-improvement ideas", chat: "in a normal chat",
    }
    parts.push(ctx[c.context] ?? `during “${c.context}”`)
  }
  if (typeof c.max_input_tokens === "number") parts.push(`the request is short (under ~${(c.max_input_tokens as number).toLocaleString()} tokens)`)
  if (typeof c.assistant_tier === "string") parts.push(`it's a ${c.assistant_tier}-tier assistant`)
  if (Array.isArray(c.capabilities_required) && c.capabilities_required.length) parts.push(`it needs ${(c.capabilities_required as string[]).join(" + ")}`)
  if (c.prefer_local === true) parts.push("private/local mode is available")
  if (parts.length === 0) return "Always"
  return "When " + parts.join(" and ")
}
function describeAction(a: Record<string, unknown>): string {
  const parts: string[] = []
  if (typeof a.model === "string") parts.push(`use ${a.model}`)
  else if (typeof a.tier === "string") parts.push(`use a ${a.tier}-tier model`)
  else if (a.use_assistant_tier === true) parts.push("use the assistant's own tier")
  else parts.push("route normally")
  if (typeof a.unavailable_fallback === "string") parts.push(`(or ${a.unavailable_fallback} if that's offline)`)
  return parts.join(" ")
}
// Pick an icon that captures what the rule does.
function ruleIcon(a: Record<string, unknown>, c: Record<string, unknown>): { Icon: typeof Brain; cls: string } {
  const m = String(a.model ?? "").toLowerCase()
  const tier = String(a.tier ?? "").toLowerCase()
  if (c.prefer_local === true || m.startsWith("local")) return { Icon: Home, cls: "text-emerald-400 bg-emerald-500/10" }
  if (tier === "frontier" || m.includes("opus") || m.includes("gpt-5") || m.includes("pro")) return { Icon: Brain, cls: "text-purple-400 bg-purple-500/10" }
  if (tier === "fast" || m.includes("haiku") || m.includes("nano") || m.includes("flash")) return { Icon: Zap, cls: "text-amber-400 bg-amber-500/10" }
  if (tier === "balanced" || m.includes("sonnet")) return { Icon: Scale, cls: "text-sky-400 bg-sky-500/10" }
  if (typeof a.model === "string") return { Icon: Target, cls: "text-sc-accent bg-sc-accent/10" }
  return { Icon: Route, cls: "text-sc-muted bg-sc-elevated" }
}

function WhatIsRouting() {
  const [open, setOpen] = useState(false)
  return (
    <div className="rounded-xl border border-sc-border bg-sc-surface">
      <button onClick={() => setOpen((v) => !v)} className="w-full flex items-center gap-2 px-4 py-3 text-sm font-medium text-sc-text">
        <Info size={15} className="text-sc-accent" /> What is Smart Routing?
        <span className="ml-auto">{open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
      </button>
      {open && (
        <div className="px-4 pb-4 space-y-3 text-xs text-sc-muted leading-relaxed">
          <p>
            SandCastles can talk to <span className="text-sc-text-secondary">dozens of AI models</span> - some are cheap and
            fast, some are powerful but pricey, and some run privately on your own machine. You don't want to pick one by
            hand every time. Routing does it automatically: for each request, it picks the <span className="text-sc-text-secondary">best model for that job</span>.
          </p>
          <div className="grid sm:grid-cols-3 gap-2">
            <div className="flex items-start gap-2 rounded-lg bg-sc-bg-raised p-2"><Zap size={14} className="text-amber-400 mt-0.5 shrink-0" /><span>Easy, quick tasks → a <strong className="text-sc-text">fast, cheap</strong> model. Saves money and time.</span></div>
            <div className="flex items-start gap-2 rounded-lg bg-sc-bg-raised p-2"><Brain size={14} className="text-purple-400 mt-0.5 shrink-0" /><span>Hard reasoning → a <strong className="text-sc-text">frontier</strong> model, so quality stays high where it matters.</span></div>
            <div className="flex items-start gap-2 rounded-lg bg-sc-bg-raised p-2"><Home size={14} className="text-emerald-400 mt-0.5 shrink-0" /><span>Private work → a <strong className="text-sc-text">local</strong> model, so sensitive data never leaves your box.</span></div>
          </div>
          <p>
            The rules below are checked <span className="text-sc-text-secondary">top to bottom</span>, and the first one that
            matches wins. The little order number just sets that order - <span className="text-sc-text-secondary">lower means checked earlier</span>.
            You rarely need to touch it; the AI picks a sensible one for you.
          </p>
        </div>
      )}
    </div>
  )
}

export default function Routing() {
  const qc = useQueryClient()
  const { data, isLoading } = useQuery({ queryKey: ["routing-rules"], queryFn: () => apiFetch<{ rules: Rule[] }>("/v1/routing-rules") })
  const [editing, setEditing] = useState<Rule | null>(null)
  const [creating, setCreating] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [aiPrompt, setAiPrompt] = useState("")
  const [editName, setEditName] = useState("")
  const [editDesc, setEditDesc] = useState("")
  const [editPriority, setEditPriority] = useState("")
  const [editCondition, setEditCondition] = useState("")
  const [editAction, setEditAction] = useState("")
  const [jsonError, setJsonError] = useState<string | null>(null)

  const toggleMut = useMutation({
    mutationFn: (d: { id: string; enabled: boolean }) => apiFetch(`/v1/routing-rules/${d.id}`, { method: "PUT", body: JSON.stringify({ enabled: d.enabled }) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["routing-rules"] }),
  })
  const [confirmDel, setConfirmDel] = useState<Rule | null>(null)
  const deleteMut = useMutation({
    mutationFn: (id: string) => apiFetch(`/v1/routing-rules/${id}`, { method: "DELETE" }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["routing-rules"] }); setConfirmDel(null) },
  })

  const draftMut = useMutation({
    mutationFn: (prompt: string) => apiFetch<Draft>("/v1/routing-rules/draft", { method: "POST", body: JSON.stringify({ prompt }) }),
    onSuccess: (d) => {
      setEditName(d.name); setEditDesc(d.description); setEditPriority(String(d.priority))
      setEditCondition(JSON.stringify(d.condition, null, 2)); setEditAction(JSON.stringify(d.action, null, 2))
      setShowAdvanced(true); setJsonError(null)
    },
    onError: (err) => setJsonError(err instanceof Error ? err.message : String(err)),
  })

  const saveMut = useMutation({
    mutationFn: (d: { id: string; priority: number; condition: string; action: string; description: string }) => {
      const body: Record<string, unknown> = { priority: d.priority, description: d.description }
      try { body.condition = JSON.parse(d.condition) } catch (e) { throw new Error(`Condition isn't valid: ${e instanceof Error ? e.message : String(e)}`) }
      try { body.action = JSON.parse(d.action) } catch (e) { throw new Error(`Action isn't valid: ${e instanceof Error ? e.message : String(e)}`) }
      return apiFetch(`/v1/routing-rules/${d.id}`, { method: "PUT", body: JSON.stringify(body) })
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["routing-rules"] }); closeModal() },
    onError: (err) => setJsonError(err instanceof Error ? err.message : String(err)),
  })
  const createMut = useMutation({
    mutationFn: (d: { name: string; description: string; priority: number; condition: string; action: string }) => {
      let cond, act
      try { cond = JSON.parse(d.condition) } catch (e) { throw new Error(`Condition isn't valid: ${e instanceof Error ? e.message : String(e)}`) }
      try { act = JSON.parse(d.action) } catch (e) { throw new Error(`Action isn't valid: ${e instanceof Error ? e.message : String(e)}`) }
      return apiFetch("/v1/routing-rules", { method: "POST", body: JSON.stringify({ name: d.name, description: d.description, priority: d.priority, condition: cond, action: act }) })
    },
    onSuccess: () => { qc.invalidateQueries({ queryKey: ["routing-rules"] }); closeModal() },
    onError: (err) => setJsonError(err instanceof Error ? err.message : String(err)),
  })

  function closeModal() { setEditing(null); setCreating(false); setShowAdvanced(false); setAiPrompt(""); setJsonError(null) }
  const openEdit = (r: Rule) => {
    setEditing(r); setCreating(false); setShowAdvanced(true)
    setEditName(r.name); setEditDesc(r.description ?? ""); setEditPriority(String(r.priority))
    setEditCondition(JSON.stringify(r.condition, null, 2)); setEditAction(JSON.stringify(r.action, null, 2))
  }
  const openCreate = () => {
    setEditing(null); setCreating(true); setShowAdvanced(false); setAiPrompt("")
    setEditName(""); setEditDesc(""); setEditPriority("100")
    setEditCondition('{\n  "always": true\n}'); setEditAction('{\n  "reason": "New rule"\n}')
  }

  // Draft preview (parsed from the textareas so it reflects AI + hand edits).
  let previewCond: Record<string, unknown> = {}, previewAct: Record<string, unknown> = {}
  try { previewCond = JSON.parse(editCondition) } catch { /* ignore */ }
  try { previewAct = JSON.parse(editAction) } catch { /* ignore */ }

  return (
    <div className="max-w-4xl space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2">
          <Route size={22} className="text-sc-accent" />
          <h1 className="text-2xl font-bold text-white">Smart Routing</h1>
        </div>
        <button onClick={openCreate} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sc-accent hover:brightness-110 text-white text-sm font-medium">
          <Sparkles size={14} /> New Rule
        </button>
      </div>
      <p className="text-sm text-sc-muted max-w-2xl leading-relaxed">
        Automatically sends each request to the best AI model - fast and cheap for easy work, powerful for hard work,
        private/local for sensitive work. It saves money, keeps things quick, and protects your data, without you picking a model every time.
      </p>

      <WhatIsRouting />

      {isLoading ? <p className="text-sc-dim">Loading…</p> : (
        <div className="space-y-2.5">
          {(data?.rules ?? []).map((r, i) => {
            const { Icon, cls } = ruleIcon(r.action, r.condition)
            return (
              <div key={r.id} className={`p-4 rounded-xl border bg-sc-surface transition-colors ${r.enabled ? "border-sc-border" : "border-sc-border/50 opacity-60"}`}>
                <div className="flex items-start gap-3">
                  <div className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${cls}`}><Icon size={18} /></div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-semibold text-white">{r.name}</span>
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-sc-elevated text-sc-dim" title="Rules are checked in order; lower number = checked earlier. First match wins.">#{i + 1} · order {r.priority}</span>
                    </div>
                    {r.description && <p className="text-xs text-sc-muted mt-0.5">{r.description}</p>}
                    <p className="text-xs text-sc-text-secondary mt-1.5">
                      <span className="text-sc-dim">{describeCondition(r.condition)}</span> → <span className="text-sc-text-bright">{describeAction(r.action)}</span>
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button onClick={() => openEdit(r)} className="text-xs text-sc-accent hover:brightness-110">Edit</button>
                    <button onClick={() => toggleMut.mutate({ id: r.id, enabled: !r.enabled })}
                      className={`px-2 py-0.5 rounded text-xs font-medium ${r.enabled ? "bg-green-500/20 text-green-400" : "bg-sc-border-strong text-sc-muted"}`}>
                      {r.enabled ? "ON" : "OFF"}
                    </button>
                    <button onClick={() => setConfirmDel(r)} title="Delete rule" className="p-1 text-sc-meta hover:text-red-400">
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {(editing || creating) && (
        <div className="fixed inset-0 bg-black/60 z-50 flex items-center justify-center p-4 overflow-y-auto" onClick={closeModal}>
          <div className="bg-sc-surface border border-sc-border-strong rounded-xl max-w-lg w-full p-6 my-8" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-bold text-white flex items-center gap-2">
                {creating ? <><Sparkles size={18} className="text-sc-accent" /> New Rule</> : <>Edit: {editing?.name}</>}
              </h2>
              <button onClick={closeModal} className="text-sc-dim hover:text-white"><X size={20} /></button>
            </div>

            {/* AI-assisted creation */}
            {creating && (
              <div className="mb-4 rounded-lg border border-sc-accent/30 bg-sc-accent/5 p-3 space-y-2">
                <label className="text-xs font-medium text-sc-text flex items-center gap-1.5"><Wand2 size={13} className="text-sc-accent" /> Describe your rule in plain English</label>
                <textarea value={aiPrompt} onChange={(e) => setAiPrompt(e.target.value)} rows={2}
                  placeholder="e.g. Send short chat messages to a fast cheap model, or: use a local model whenever private mode is on"
                  className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm" />
                <button onClick={() => aiPrompt.trim() && draftMut.mutate(aiPrompt.trim())} disabled={!aiPrompt.trim() || draftMut.isPending}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded bg-sc-accent text-white text-sm hover:brightness-110 disabled:opacity-50">
                  {draftMut.isPending ? <><Loader2 size={13} className="animate-spin" /> Writing the rule…</> : <><Wand2 size={13} /> Draft with AI</>}
                </button>
                <p className="text-[10px] text-sc-dim">The AI fills in the details below. Review, tweak if you like, then Create.</p>
              </div>
            )}

            {/* Human-readable preview of the current draft */}
            {(editName || Object.keys(previewAct).length > 0) && (
              <div className="mb-4 rounded-lg bg-sc-bg-raised p-3">
                <div className="text-sm font-medium text-white">{editName || "(unnamed rule)"}</div>
                {editDesc && <div className="text-xs text-sc-muted mt-0.5">{editDesc}</div>}
                <div className="text-xs text-sc-text-secondary mt-1.5"><span className="text-sc-dim">{describeCondition(previewCond)}</span> → <span className="text-sc-text-bright">{describeAction(previewAct)}</span></div>
              </div>
            )}

            <div className="space-y-3">
              {creating && (
                <div>
                  <label className="text-xs text-sc-dim">Name</label>
                  <input value={editName} onChange={(e) => setEditName(e.target.value)} placeholder="my-rule" className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm" />
                </div>
              )}
              <div>
                <label className="text-xs text-sc-dim">Description (plain English)</label>
                <input value={editDesc} onChange={(e) => setEditDesc(e.target.value)} placeholder="What this rule does, in one sentence" className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm" />
              </div>

              <button onClick={() => setShowAdvanced((v) => !v)} className="flex items-center gap-1 text-[11px] text-sc-muted hover:text-sc-text">
                {showAdvanced ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Advanced (order &amp; raw rule)
              </button>
              {showAdvanced && (
                <div className="space-y-3 rounded-lg border border-sc-border bg-sc-bg-raised p-3">
                  <div>
                    <label className="text-xs text-sc-dim flex items-center gap-1"><Gauge size={11} /> Order <span className="text-sc-meta">(lower = checked first)</span></label>
                    <input value={editPriority} onChange={(e) => setEditPriority(e.target.value)} className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm" />
                  </div>
                  <div>
                    <label className="text-xs text-sc-dim">Condition (JSON)</label>
                    <textarea value={editCondition} onChange={(e) => setEditCondition(e.target.value)} rows={3} className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm font-mono" />
                  </div>
                  <div>
                    <label className="text-xs text-sc-dim">Action (JSON)</label>
                    <textarea value={editAction} onChange={(e) => setEditAction(e.target.value)} rows={3} className="w-full px-3 py-2 rounded bg-sc-bg border border-sc-border text-white text-sm font-mono" />
                  </div>
                </div>
              )}

              {jsonError && <p className="text-xs text-red-400">{jsonError}</p>}
              <button onClick={() => {
                setJsonError(null)
                if (creating) createMut.mutate({ name: editName, description: editDesc, priority: parseInt(editPriority) || 100, condition: editCondition, action: editAction })
                else if (editing) saveMut.mutate({ id: editing.id, priority: parseInt(editPriority) || editing.priority, condition: editCondition, action: editAction, description: editDesc })
              }} disabled={saveMut.isPending || createMut.isPending || (creating && !editName.trim())}
                className="px-4 py-2 rounded bg-sc-accent hover:brightness-110 disabled:opacity-50 text-white text-sm font-medium">
                {creating ? "Create rule" : "Save changes"}
              </button>
            </div>
          </div>
        </div>
      )}
      {confirmDel && (
        <ConfirmDialog
          title="Delete routing rule?"
          message={`"${confirmDel.name}" will be permanently removed. This can't be undone.`}
          confirmLabel="Delete"
          pending={deleteMut.isPending}
          onCancel={() => setConfirmDel(null)}
          onConfirm={() => deleteMut.mutate(confirmDel.id)}
        />
      )}
    </div>
  )
}
